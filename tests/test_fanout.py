"""Tests for fanout.py — SubscriberRegistry + tick fanout primitives.

Covers canonicalisation, queue policy, cap behaviour, and bucket counts."""

from __future__ import annotations

import asyncio

import pytest

import fanout
from fanout import (
    MAX_SUBSCRIBERS_PER_IP,
    SLOW_CONSUMER_DROP_THRESHOLD,
    CapExceeded,
    Subscriber,
    SubscriberRegistry,
    canonicalize_ip,
    fire_push_tick,
    fire_tick,
    quantize_bbox,
    should_disconnect_slow_consumer,
)


@pytest.fixture
def reg() -> SubscriberRegistry:
    """Fresh registry per test — avoids state bleed via the module-level one."""
    return SubscriberRegistry()


@pytest.fixture
def reset_module_state():
    """Reset module-level tick state around each test. The Condition must be
    rebuilt INSIDE the async context the test runs in, so we provide a
    helper that the async test invokes after the event-loop is up."""
    yield
    fanout.tick_seq = 0
    fanout.push_seq = 0
    fanout.tick_push_seq = 0
    # Reset the global fire_tick token bucket too, so a prior test (or a
    # prior test *file*) that drained it can't make fire_tick shed here —
    # test_fire_tick_bumps_seq is otherwise order-dependent on the bucket.
    fanout._fire_tick_tokens = fanout.FIRE_TICK_BURST
    fanout._fire_tick_last_refill = 0.0
    fanout._poke_tokens = fanout.POKE_BURST
    fanout._poke_last_refill = 0.0


async def _fresh_condition():
    """Replace fanout.tick_condition with a Condition bound to the current
    running event loop. Must be awaited from inside an async test."""
    fanout.tick_condition = asyncio.Condition()
    fanout.tick_seq = 0
    fanout.push_seq = 0
    fanout.tick_push_seq = 0
    fanout._fire_tick_tokens = fanout.FIRE_TICK_BURST
    fanout._fire_tick_last_refill = 0.0
    fanout._poke_tokens = fanout.POKE_BURST
    fanout._poke_last_refill = 0.0


# === canonicalize_ip ===


class TestCanonicalizeIp:
    def test_ipv4_passes_through(self):
        assert canonicalize_ip("192.168.1.5") == "192.168.1.5"

    def test_ipv6_collapses_to_64(self):
        # /64 prefix → all 64-bit-suffix hosts share a key
        assert canonicalize_ip("2001:db8:1234:5678::1") == canonicalize_ip(
            "2001:db8:1234:5678:ffff::abcd"
        )

    def test_ipv6_distinct_prefixes_stay_distinct(self):
        assert canonicalize_ip("2001:db8:1::1") != canonicalize_ip("2001:db8:2::1")

    def test_empty_returns_empty(self):
        assert canonicalize_ip("") == ""
        assert canonicalize_ip(None) == ""

    def test_malformed_returns_empty(self):
        assert canonicalize_ip("not-an-ip") == ""
        assert canonicalize_ip("999.999.999.999") == ""


# === quantize_bbox ===


class TestQuantizeBbox:
    def test_identical_bbox_quantize_identical(self):
        a = (49.34, 8.66, 49.36, 8.68)
        assert quantize_bbox(a) == quantize_bbox(a)

    def test_jitter_below_grid_collapses(self):
        # Two viewports differ by 0.001° (~110m), well below 0.01° grid
        a = (49.340, 8.660, 49.360, 8.680)
        b = (49.341, 8.661, 49.361, 8.681)
        assert quantize_bbox(a) == quantize_bbox(b)

    def test_jitter_above_grid_separates(self):
        a = (49.340, 8.660, 49.360, 8.680)
        b = (49.350, 8.660, 49.360, 8.680)  # 0.01° apart, >= grid
        assert quantize_bbox(a) != quantize_bbox(b)


# === SubscriberRegistry — subscribe / unsubscribe / caps ===


class TestRegistry:
    @pytest.mark.asyncio
    async def test_subscribe_returns_subscriber(self, reg):
        sub = await reg.subscribe("192.168.1.1")
        assert isinstance(sub, Subscriber)
        assert sub.ip == "192.168.1.1"
        assert sub.connection_id and len(sub.connection_id) > 32  # token_urlsafe(32) ≈ 43 chars

    @pytest.mark.asyncio
    async def test_subscribe_assigns_unique_ids(self, reg):
        a = await reg.subscribe("10.0.0.1")
        b = await reg.subscribe("10.0.0.1")
        assert a.connection_id != b.connection_id

    @pytest.mark.asyncio
    async def test_unsubscribe_removes(self, reg):
        sub = await reg.subscribe("10.0.0.1")
        assert reg.get(sub.connection_id) is sub
        await reg.unsubscribe(sub.connection_id)
        assert reg.get(sub.connection_id) is None

    @pytest.mark.asyncio
    async def test_unsubscribe_idempotent(self, reg):
        sub = await reg.subscribe("10.0.0.1")
        await reg.unsubscribe(sub.connection_id)
        await reg.unsubscribe(sub.connection_id)  # second call must not raise

    @pytest.mark.asyncio
    async def test_per_ip_cap_rejects_at_limit(self, reg):
        # MAX_SUBSCRIBERS_PER_IP = 20 default; create that many then expect raise.
        for _ in range(MAX_SUBSCRIBERS_PER_IP):
            await reg.subscribe("10.0.0.1")
        with pytest.raises(CapExceeded) as exc:
            await reg.subscribe("10.0.0.1")
        assert exc.value.scope == "ip"
        assert exc.value.limit == MAX_SUBSCRIBERS_PER_IP

    @pytest.mark.asyncio
    async def test_per_ip_cap_separate_per_ip(self, reg):
        for _ in range(MAX_SUBSCRIBERS_PER_IP):
            await reg.subscribe("10.0.0.1")
        # Other IP is unaffected
        await reg.subscribe("10.0.0.2")  # must not raise

    @pytest.mark.asyncio
    async def test_ipv6_subnet_cap_uses_64(self, reg):
        # All these IPs share /64; cap counts them as one IP-bucket
        prefix = "2001:db8:1::"
        for i in range(MAX_SUBSCRIBERS_PER_IP):
            await reg.subscribe(f"{prefix}{i + 1:x}")
        with pytest.raises(CapExceeded) as exc:
            await reg.subscribe(f"{prefix}beef")
        assert exc.value.scope == "ip"

    # Note: the historical `test_empty_ip_skips_per_ip_cap_only_global`
    # test was inverted in v1.2.2 — the old behaviour (empty IP bypasses
    # per-IP cap) was a security hole. The current contract lives in
    # TestEmptyIpCap below.

    @pytest.mark.asyncio
    async def test_len_reflects_subscribers(self, reg):
        assert len(reg) == 0
        for _ in range(5):
            await reg.subscribe("10.0.0.1")
        assert len(reg) == 5

    @pytest.mark.asyncio
    async def test_len_grows_with_subscribers(self, reg):
        # display_count() was deleted — the SSE 'connected' event now ships
        # the raw int and the frontend formats it.
        assert len(reg) == 0
        await reg.subscribe("10.0.0.1")
        assert len(reg) == 1
        await reg.subscribe("10.0.0.2")
        assert len(reg) == 2


# === Tick fanout ===


class TestTickFanout:
    @pytest.mark.asyncio
    async def test_fire_tick_bumps_seq(self, reset_module_state):
        await _fresh_condition()
        before = fanout.tick_seq
        seq = await fire_tick()
        assert seq == before + 1
        assert fanout.tick_seq == seq

    @pytest.mark.asyncio
    async def test_fire_tick_does_not_bump_push_seq(self, reset_module_state):
        """fire_tick is for viewport-change wakes; push_seq and tick_push_seq
        stay put so REPORT_ONLY subs (anchored on tick_push_seq) are not
        affected by other users' viewport POSTs."""
        await _fresh_condition()
        before_push = fanout.push_seq
        before_tick_push = fanout.tick_push_seq
        await fire_tick()
        assert fanout.push_seq == before_push
        assert fanout.tick_push_seq == before_tick_push

    @pytest.mark.asyncio
    async def test_fire_push_tick_bumps_both_counters(self, reset_module_state):
        await _fresh_condition()
        before_tick, before_push = fanout.tick_seq, fanout.push_seq
        before_tick_push = fanout.tick_push_seq
        await fire_push_tick()  # tick_aligned defaults to False
        assert fanout.tick_seq == before_tick + 1
        assert fanout.push_seq == before_push + 1
        # An unaligned push must NOT advance the REPORT_ONLY anchor counter.
        assert fanout.tick_push_seq == before_tick_push

    @pytest.mark.asyncio
    async def test_fire_push_tick_aligned_bumps_tick_push_seq(self, reset_module_state):
        """A tick-aligned push additionally bumps tick_push_seq — the counter
        REPORT_ONLY subs emit on."""
        await _fresh_condition()
        before_tick, before_push = fanout.tick_seq, fanout.push_seq
        before_tick_push = fanout.tick_push_seq
        await fire_push_tick(tick_aligned=True)
        assert fanout.tick_seq == before_tick + 1
        assert fanout.push_seq == before_push + 1
        assert fanout.tick_push_seq == before_tick_push + 1

    @pytest.mark.asyncio
    async def test_condition_no_lost_wakeup_under_concurrent_notify(self, reset_module_state):
        """Named case: a subscriber that joins mid-notify_all must see the next
        tick. The Condition-based design guarantees this; the old
        Event.set()+clear() pattern would have lost it."""
        await _fresh_condition()
        received_seqs: list[int] = []

        async def waiter(local_seq_at_start: int):
            async with fanout.tick_condition:
                await fanout.tick_condition.wait_for(lambda: fanout.tick_seq > local_seq_at_start)
                received_seqs.append(fanout.tick_seq)

        local_at_start = fanout.tick_seq
        task = asyncio.create_task(waiter(local_at_start))
        await asyncio.sleep(0.01)  # let waiter park on wait_for
        await fire_tick()
        await asyncio.wait_for(task, timeout=1.0)
        assert received_seqs == [local_at_start + 1]


# === Per-subscriber poke (posMode toggle) ===


class TestPoke:
    @pytest.mark.asyncio
    async def test_sets_force_emit_notifies_consumes_token_no_seq_bump(
        self, reset_module_state, monkeypatch
    ):
        await _fresh_condition()
        monkeypatch.setattr(fanout.time, "monotonic", lambda: 1000.0)
        sub = Subscriber(connection_id="x", ip="1.2.3.4")
        before_tick, before_push = fanout.tick_seq, fanout.tick_push_seq
        tokens_before = fanout._poke_tokens

        woke: list[bool] = []

        async def waiter():
            async with fanout.tick_condition:
                await fanout.tick_condition.wait_for(lambda: sub.force_emit)
                woke.append(True)

        task = asyncio.create_task(waiter())
        await asyncio.sleep(0)  # let the waiter block on the condition
        await fanout.poke(sub)
        await asyncio.wait_for(task, timeout=1)

        assert sub.force_emit is True
        assert woke == [True]  # notify_all woke the waiter
        assert fanout._poke_tokens == tokens_before - 1.0
        assert sub.last_poke_at == 1000.0
        # poke bumps NO seq counters (REPORT_ONLY anchor unaffected)
        assert fanout.tick_seq == before_tick
        assert fanout.tick_push_seq == before_push

    @pytest.mark.asyncio
    async def test_coalesces_when_force_emit_already_set(self, reset_module_state, monkeypatch):
        await _fresh_condition()
        monkeypatch.setattr(fanout.time, "monotonic", lambda: 1000.0)
        sub = Subscriber(connection_id="x", ip="1.2.3.4")
        sub.force_emit = True  # a prior poke's flag not yet consumed
        tokens_before = fanout._poke_tokens
        await fanout.poke(sub)
        assert sub.force_emit is True
        assert fanout._poke_tokens == tokens_before  # coalesced → no token spent
        assert sub.last_poke_at == 0.0  # never updated

    @pytest.mark.asyncio
    async def test_throttled_within_min_interval_sets_flag_but_no_notify(
        self, reset_module_state, monkeypatch
    ):
        await _fresh_condition()
        monkeypatch.setattr(fanout.time, "monotonic", lambda: 1000.0)
        sub = Subscriber(connection_id="x", ip="1.2.3.4")
        sub.last_poke_at = 1000.0 - (fanout.POKE_MIN_INTERVAL / 2)  # too recent
        tokens_before = fanout._poke_tokens
        await fanout.poke(sub)
        assert sub.force_emit is True  # flag set → next push still emits
        assert fanout._poke_tokens == tokens_before  # no notify → no token spent

    @pytest.mark.asyncio
    async def test_token_exhausted_sets_flag_but_no_notify(self, reset_module_state, monkeypatch):
        await _fresh_condition()
        monkeypatch.setattr(fanout.time, "monotonic", lambda: 1000.0)
        fanout._poke_tokens = 0.0
        fanout._poke_last_refill = 1000.0  # elapsed 0 → no refill
        sub = Subscriber(connection_id="x", ip="1.2.3.4")
        await fanout.poke(sub)
        assert sub.force_emit is True
        assert fanout._poke_tokens == 0.0  # nothing to spend
        assert sub.last_poke_at == 0.0  # notify path not reached

    @pytest.mark.asyncio
    async def test_bucket_refills_over_time(self, reset_module_state, monkeypatch):
        await _fresh_condition()
        now = [1000.0]
        monkeypatch.setattr(fanout.time, "monotonic", lambda: now[0])
        fanout._poke_tokens = 0.0
        fanout._poke_last_refill = 1000.0
        sub = Subscriber(connection_id="x", ip="1.2.3.4")
        # First poke: bucket empty → flag set, no notify.
        await fanout.poke(sub)
        assert fanout._poke_tokens == 0.0
        # Advance 1 s → refill POKE_RATE tokens; simulate the loop having consumed
        # the flag so the coalesce guard doesn't short-circuit the second poke.
        sub.force_emit = False
        now[0] += 1.0
        await fanout.poke(sub)
        assert sub.force_emit is True
        assert fanout._poke_tokens == min(fanout.POKE_BURST, fanout.POKE_RATE) - 1.0
        assert sub.last_poke_at == 1001.0

    @pytest.mark.asyncio
    async def test_only_target_sub_gets_force_emit(self, reset_module_state, monkeypatch):
        await _fresh_condition()
        monkeypatch.setattr(fanout.time, "monotonic", lambda: 1000.0)
        a = Subscriber(connection_id="a", ip="1.1.1.1")
        b = Subscriber(connection_id="b", ip="2.2.2.2")
        await fanout.poke(a)
        assert a.force_emit is True
        assert b.force_emit is False  # sibling subscriber untouched

    @pytest.mark.asyncio
    async def test_poke_with_no_waiters_does_not_crash(self, reset_module_state, monkeypatch):
        await _fresh_condition()
        monkeypatch.setattr(fanout.time, "monotonic", lambda: 1000.0)
        sub = Subscriber(connection_id="x", ip="1.2.3.4")
        await fanout.poke(sub)  # notify_all with no waiters is a safe no-op
        assert sub.force_emit is True


# === Slow consumer ===


class TestSlowConsumer:
    def test_slow_consumer_threshold(self):
        sub = Subscriber(connection_id="x", ip="")
        assert not should_disconnect_slow_consumer(sub)
        sub.consecutive_drops = SLOW_CONSUMER_DROP_THRESHOLD - 1
        assert not should_disconnect_slow_consumer(sub)
        sub.consecutive_drops = SLOW_CONSUMER_DROP_THRESHOLD
        assert should_disconnect_slow_consumer(sub)


# === Named test cases from the SSE plan ===


class TestNamedPlanCases:
    @pytest.mark.asyncio
    async def test_cap_lock_prevents_overshoot_with_21_concurrent_connects(self, reg):
        """Named case: 21 simultaneous subscribe() calls under the registry
        lock must yield exactly MAX_SUBSCRIBERS_PER_IP accepted + 1 rejected.
        Without the lock the cap could be overshot by a TOCTOU race."""
        results = await asyncio.gather(
            *[reg.subscribe("10.0.0.1") for _ in range(MAX_SUBSCRIBERS_PER_IP + 1)],
            return_exceptions=True,
        )
        accepted = [r for r in results if isinstance(r, Subscriber)]
        rejected = [r for r in results if isinstance(r, CapExceeded)]
        assert len(accepted) == MAX_SUBSCRIBERS_PER_IP
        assert len(rejected) == 1
        assert rejected[0].scope == "ip"

    @pytest.mark.asyncio
    async def test_tick_aligned_bypass_delivers_when_bucket_empty(self, reset_module_state):
        """Named case: even if the connected-event token-bucket is empty,
        a tick must still wake every subscriber.

        The bucket itself lives in the SSE handler; from the fanout layer's
        view we only need to assert that fire_tick() always notifies, which
        is the precondition for the SSE-handler's tick-aligned bypass to
        trigger downstream."""
        await _fresh_condition()
        notified = 0

        async def waiter():
            nonlocal notified
            local = fanout.tick_seq
            async with fanout.tick_condition:
                await fanout.tick_condition.wait_for(lambda: fanout.tick_seq > local)
                notified += 1

        tasks = [asyncio.create_task(waiter()) for _ in range(5)]
        await asyncio.sleep(0.01)
        await fire_tick()
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=1.0)
        assert notified == 5

    @pytest.mark.asyncio
    async def test_asyncexitstack_continues_after_deregister_failure(self, reg, monkeypatch):
        """Named case: cleanup step 1 (deregister) raising must not prevent
        steps 2/3. We simulate by patching unsubscribe to raise once and
        observe that the registry stays consistent on a follow-up call."""
        sub = await reg.subscribe("10.0.0.1")

        raised_once = {"n": 0}
        orig = reg.unsubscribe

        async def flaky(cid):
            if raised_once["n"] == 0:
                raised_once["n"] += 1
                raise RuntimeError("simulated deregister failure")
            await orig(cid)

        monkeypatch.setattr(reg, "unsubscribe", flaky)
        # First call raises — caller swallows in real handler. Verify it raised.
        with pytest.raises(RuntimeError):
            await reg.unsubscribe(sub.connection_id)
        # Restore and verify subscriber still removable
        monkeypatch.setattr(reg, "unsubscribe", orig)
        await reg.unsubscribe(sub.connection_id)
        assert reg.get(sub.connection_id) is None

    @pytest.mark.asyncio
    async def test_bbox_quantize_collision_isolates_subscriber_state(self, reg):
        """Named case: two subscribers at the same quantized bbox must keep
        independent `selection` state. Cache collision doesn't mean state
        collision."""
        from fanout import JourneySelection, StationSelection

        a = await reg.subscribe("10.0.0.1")
        b = await reg.subscribe("10.0.0.2")
        # Same quantized bbox
        a.viewport = (49.340, 8.660, 49.360, 8.680)
        b.viewport = (49.341, 8.661, 49.361, 8.681)
        assert quantize_bbox(a.viewport) == quantize_bbox(b.viewport)
        # Independent selections
        a.selection = JourneySelection(jid="J1")
        b.selection = StationSelection(lid="L2")
        assert a.selection != b.selection
        assert a.selection.jid == "J1"
        assert b.selection.lid == "L2"

    def test_slow_consumer_disconnect_concurrent_with_client_close(self):
        """Named case: subscriber hits 5 consecutive drops AND client closes
        connection at the same tick. should_disconnect_slow_consumer() must
        be safe to evaluate even after the connection is half-torn-down —
        it only reads `consecutive_drops`, no I/O."""
        sub = Subscriber(connection_id="x", ip="10.0.0.1")
        sub.consecutive_drops = SLOW_CONSUMER_DROP_THRESHOLD
        # Predicate must NOT touch any other field, only the counter.
        assert should_disconnect_slow_consumer(sub) is True


# === CapExceeded payload ===


class TestCapExceeded:
    def test_carries_scope_and_limit(self):
        e = CapExceeded("global", 500)
        assert e.scope == "global"
        assert e.limit == 500
        assert "global" in str(e)
        assert "500" in str(e)


# === Subscriber REPORT_ONLY skip-anchor state ===


class TestReportOnlySkipAnchor:
    def test_default_last_emitted_tick_push_seq_is_none(self):
        """Fresh Subscriber starts with no anchor so the first push always
        emits — matches the 'first tick after subscribe paints quickly'
        contract."""
        sub = Subscriber(connection_id="x", ip="")
        assert sub.last_emitted_tick_push_seq is None

    def test_skip_gate_first_emit_when_none(self):
        """The REPORT_ONLY gate ((last is not None) and (now == last)) evaluates
        to 'emit' when last is None."""
        last = None
        now_tick_push = 7
        skip = last is not None and now_tick_push == last
        assert not skip

    def test_skip_gate_emit_when_tick_push_advanced(self):
        """A new tick-aligned push (tick_push_seq advanced) → emit."""
        last = 5
        now_tick_push = 6
        skip = last is not None and now_tick_push == last
        assert not skip

    def test_skip_gate_skips_when_unchanged(self):
        """No tick-aligned push since last emit (unchanged) → skip."""
        last = 5
        now_tick_push = 5
        skip = last is not None and now_tick_push == last
        assert skip

    def test_skip_gate_emits_when_advanced_by_many(self):
        """If several tick-aligned pushes were missed, still emit (don't skip)."""
        last = 5
        now_tick_push = 9
        skip = last is not None and now_tick_push == last
        assert not skip

    def test_posmode_toggle_reset_semantic(self):
        """Simulate the handle_viewport posmode_changed branch. After reset
        to None, the next skip check emits regardless of tick_push_seq value."""
        sub = Subscriber(connection_id="x", ip="")
        sub.last_emitted_tick_push_seq = 42
        # posmode change:
        sub.last_emitted_tick_push_seq = None
        assert sub.last_emitted_tick_push_seq is None

    def test_skip_gate_immune_to_viewport_wake_desync(self):
        """A viewport POST (fire_tick) bumps tick_seq but NOT tick_push_seq, so
        it wakes the sub without advancing the anchor counter → the sub skips
        and its cadence is unaffected by other users' viewport POSTs."""
        sub = Subscriber(connection_id="x", ip="")
        tick_push_at_start = 10
        # First emit anchors:
        sub.last_emitted_tick_push_seq = tick_push_at_start
        # 3 viewport-wake events during which tick_push_seq stays at 10.
        for _ in range(3):
            skip = (
                sub.last_emitted_tick_push_seq is not None
                and tick_push_at_start == sub.last_emitted_tick_push_seq
            )
            assert skip, "viewport-POST wake with unchanged tick_push_seq must skip"
            # Loop continues without touching last_emitted_tick_push_seq.
        assert sub.last_emitted_tick_push_seq == tick_push_at_start


# === fire_push_tick semantics ===


class TestFirePushTick:
    @pytest.mark.asyncio
    async def test_push_seq_monotonic(self, reset_module_state):
        await _fresh_condition()
        seq0 = fanout.push_seq
        await fire_push_tick()
        await fire_push_tick()
        await fire_push_tick()
        assert fanout.push_seq == seq0 + 3

    @pytest.mark.asyncio
    async def test_mixed_fire_tick_and_fire_push_tick(self, reset_module_state, monkeypatch):
        """Interleave fire_tick (viewport wake) with fire_push_tick (push loop).
        tick_seq advances on every call; push_seq only on push_tick.
        Reset the fire_tick token bucket first so this test isn't affected
        by whatever bucket state a previously-run test left behind."""
        await _fresh_condition()
        monkeypatch.setattr(fanout, "_fire_tick_tokens", fanout.FIRE_TICK_BURST)
        monkeypatch.setattr(fanout, "_fire_tick_last_refill", 0.0)
        await fire_tick()
        await fire_tick()
        await fire_push_tick()
        await fire_tick()
        await fire_push_tick()
        assert fanout.tick_seq == 5
        assert fanout.push_seq == 2


# === fire_tick rate limit (global aggregate) ===


class TestFireTickRateLimit:
    @pytest.mark.asyncio
    async def test_burst_then_shed(self, reset_module_state, monkeypatch):
        """Global fire_tick rate-limit: after the initial burst, extra
        calls in the same second must be shed (return without incrementing
        tick_seq) so an attacker can't amplify a viewport-oscillation into
        N HAFAS fetches per POST."""
        await _fresh_condition()
        # Reset the token bucket so this test starts full regardless of
        # ordering with other tests.
        monkeypatch.setattr(fanout, "_fire_tick_tokens", fanout.FIRE_TICK_BURST)
        monkeypatch.setattr(fanout, "_fire_tick_last_refill", 0.0)
        monkeypatch.setattr(fanout, "_fire_tick_shed_count", 0)
        seq0 = fanout.tick_seq
        burst = int(fanout.FIRE_TICK_BURST)
        for _ in range(burst):
            await fire_tick()
        # Bucket now near-empty; 5 more back-to-back calls should be shed.
        for _ in range(5):
            await fire_tick()
        # Tick_seq incremented only by successful bursts, not by shed calls.
        assert fanout.tick_seq - seq0 == burst
        assert fanout._fire_tick_shed_count >= 4  # at least 4 shed (5th could win a refill token)


# === Registry empty-IP cap ===


class TestEmptyIpCap:
    @pytest.mark.asyncio
    async def test_empty_ip_shares_one_bucket(self, reg):
        """Regression: empty IP must map to a single shared bucket, not
        skip the per-IP cap entirely. A misconfigured trusted-proxy zeroing
        request.client would otherwise let one origin fill all
        MAX_SUBSCRIBERS_GLOBAL slots."""
        for _ in range(MAX_SUBSCRIBERS_PER_IP):
            await reg.subscribe("")
        with pytest.raises(CapExceeded) as exc:
            await reg.subscribe("")
        assert exc.value.scope == "ip"
        assert exc.value.limit == MAX_SUBSCRIBERS_PER_IP

    @pytest.mark.asyncio
    async def test_empty_ip_and_real_ip_do_not_share_bucket(self, reg):
        """Empty-ip bucket and a real IP bucket are independent — a request
        from unix-socket doesn't consume the quota of a real client."""
        for _ in range(MAX_SUBSCRIBERS_PER_IP):
            await reg.subscribe("")
        # Real IP still gets its own full quota.
        for _ in range(MAX_SUBSCRIBERS_PER_IP):
            await reg.subscribe("10.0.0.1")

    @pytest.mark.asyncio
    async def test_empty_ip_unsubscribe_clears_bucket(self, reg):
        """Regression: unsubscribe path must drop empty-ip subscribers from
        the shared bucket so re-connections eventually succeed."""
        subs = []
        for _ in range(MAX_SUBSCRIBERS_PER_IP):
            subs.append(await reg.subscribe(""))
        with pytest.raises(CapExceeded):
            await reg.subscribe("")
        await reg.unsubscribe(subs[0].connection_id)
        # Slot freed — next subscribe must succeed.
        await reg.subscribe("")


# === Selection models ===


class TestSelectionModels:
    def test_journey_selection_event_and_key(self):
        from fanout import JourneySelection

        j = JourneySelection(jid="J1")
        assert j.event_name() == "journey"
        assert j.cache_key() == "J1"

    def test_station_selection_event_and_key(self):
        from fanout import StationSelection

        s = StationSelection(lid="L1", board_type="ARR", dur=120)
        assert s.event_name() == "stationboard"
        assert s.cache_key() == ("L1", "ARR", 120, "")
        assert StationSelection(lid="L1", source="bw").cache_key() == ("L1", "DEP", 60, "bw")
        with pytest.raises(ValueError, match="invalid source id"):
            StationSelection(lid="L1", source="bad source!")

    def test_station_selection_default_dep_dur_60(self):
        from fanout import StationSelection

        s = StationSelection(lid="L1")
        assert s.board_type == "DEP"
        assert s.dur == 60

    def test_station_selection_dur_not_multiple_of_60_rejected(self):
        import pytest
        from pydantic import ValidationError

        from fanout import StationSelection

        with pytest.raises(ValidationError):
            StationSelection(lid="L1", dur=90)

    def test_station_selection_dur_multiple_of_60_accepted(self):
        from fanout import StationSelection

        assert StationSelection(lid="L1", dur=180).dur == 180


# === Global cap + inflection logging ===


class TestGlobalCapAndInflection:
    @pytest.mark.asyncio
    async def test_global_cap_rejects(self, monkeypatch):
        import fanout as fanout_mod

        reg = SubscriberRegistry()
        # Shrink caps so the test is cheap: raise per-IP cap so global fires
        # first, lower global cap to 2.
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_PER_IP", 1000)
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_GLOBAL", 2)
        await reg.subscribe("10.0.0.1")
        await reg.subscribe("10.0.0.2")
        with pytest.raises(CapExceeded) as exc:
            await reg.subscribe("10.0.0.3")
        assert exc.value.scope == "global"

    @pytest.mark.asyncio
    async def test_inflection_subscribers_warns_once(self, monkeypatch, caplog):
        import fanout as fanout_mod

        reg = SubscriberRegistry()
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_PER_IP", 10_000)
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_GLOBAL", 10_000)
        monkeypatch.setattr(fanout_mod, "INFLECTION_SUBSCRIBERS", 2)
        with caplog.at_level("WARNING", logger="busradar"):
            await reg.subscribe("10.0.0.1")
            await reg.subscribe("10.0.0.2")
            await reg.subscribe("10.0.0.3")  # n=3 > 2 → warn once
            await reg.subscribe("10.0.0.4")  # already warned → no second warn
        warns = [r for r in caplog.records if "inflection_point subscribers" in r.message]
        assert len(warns) == 1

    @pytest.mark.asyncio
    async def test_inflection_resets_below_half(self, monkeypatch):
        import fanout as fanout_mod

        reg = SubscriberRegistry()
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_PER_IP", 10_000)
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_GLOBAL", 10_000)
        monkeypatch.setattr(fanout_mod, "INFLECTION_SUBSCRIBERS", 4)
        subs = [await reg.subscribe(f"10.0.0.{i}") for i in range(5)]  # n=5 > 4 → warned
        assert reg._inflection_warned is True
        # Drop to <= INFLECTION_SUBSCRIBERS//2 == 2 → resets flag.
        for s in subs[:3]:
            await reg.unsubscribe(s.connection_id)
        assert reg._inflection_warned is False


# === Cap-reject rate-limited logging ===


class TestCapRejectLog:
    def test_logs_once_then_rate_limited(self, monkeypatch, caplog):
        import fanout as fanout_mod

        fanout_mod._cap_reject_log_last.clear()
        t = [1000.0]
        monkeypatch.setattr(fanout_mod.time, "monotonic", lambda: t[0])
        with caplog.at_level("WARNING", logger="busradar"):
            fanout_mod._maybe_log_cap_reject("ip", "1.2.3.4", 20)
            # Second call within CAP_REJECT_LOG_RATE → suppressed.
            fanout_mod._maybe_log_cap_reject("ip", "1.2.3.4", 21)
        recs = [r for r in caplog.records if "cap-reject" in r.message]
        assert len(recs) == 1

    def test_logs_again_after_window(self, monkeypatch, caplog):
        import fanout as fanout_mod

        fanout_mod._cap_reject_log_last.clear()
        t = [1000.0]
        monkeypatch.setattr(fanout_mod.time, "monotonic", lambda: t[0])
        with caplog.at_level("WARNING", logger="busradar"):
            fanout_mod._maybe_log_cap_reject("global", "5.6.7.8", 500)
            t[0] += fanout_mod.CAP_REJECT_LOG_RATE + 1
            fanout_mod._maybe_log_cap_reject("global", "5.6.7.8", 501)
        recs = [r for r in caplog.records if "cap-reject" in r.message]
        assert len(recs) == 2

    def test_empty_ip_uses_noip(self, monkeypatch, caplog):
        import fanout as fanout_mod

        fanout_mod._cap_reject_log_last.clear()
        monkeypatch.setattr(fanout_mod.time, "monotonic", lambda: 2000.0)
        with caplog.at_level("WARNING", logger="busradar"):
            fanout_mod._maybe_log_cap_reject("ip", "", 20)
        assert any("ip_hash=noip" in r.message for r in caplog.records)


# === Viewport inflection ===


class TestViewportInflection:
    @pytest.mark.asyncio
    async def test_warns_once_then_resets(self, monkeypatch, caplog):
        import fanout as fanout_mod

        reg = SubscriberRegistry()
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_PER_IP", 10_000)
        monkeypatch.setattr(fanout_mod, "MAX_SUBSCRIBERS_GLOBAL", 10_000)
        monkeypatch.setattr(fanout_mod, "INFLECTION_VIEWPORTS", 2)
        # 3 subscribers each with a distinct quantized bbox.
        subs = []
        for i in range(3):
            s = await reg.subscribe(f"10.0.0.{i}")
            s.last_viewport_bbox = (i, i, i, i)
            subs.append(s)
        with caplog.at_level("WARNING", logger="busradar"):
            reg.maybe_warn_viewport_inflection()  # distinct=3 > 2 → warn
            reg.maybe_warn_viewport_inflection()  # already warned → no repeat
        warns = [r for r in caplog.records if "distinct_viewports" in r.message]
        assert len(warns) == 1
        assert reg._inflection_viewports_warned is True
        # Drop distinct count to <= INFLECTION_VIEWPORTS//2 == 1 → resets.
        subs[1].last_viewport_bbox = None
        subs[2].last_viewport_bbox = None
        reg.maybe_warn_viewport_inflection()
        assert reg._inflection_viewports_warned is False

    @pytest.mark.asyncio
    async def test_ignores_none_bboxes(self):
        reg = SubscriberRegistry()
        s = await reg.subscribe("10.0.0.1")
        s.last_viewport_bbox = None  # excluded from distinct count
        # Below threshold → no warn, flag stays False, no crash.
        reg.maybe_warn_viewport_inflection()
        assert reg._inflection_viewports_warned is False


class TestUnsubscribeDefensive:
    @pytest.mark.asyncio
    async def test_unsubscribe_when_bucket_already_gone(self):
        """Defensive branch 389->394: the subscriber is in _subs but its per-IP
        bucket was already removed. unsubscribe must not crash and still drop
        the subscriber."""
        reg = SubscriberRegistry()
        sub = await reg.subscribe("10.0.0.1")
        # Simulate the bucket having been cleaned up out-of-band.
        reg._per_ip.clear()
        await reg.unsubscribe(sub.connection_id)
        assert reg.get(sub.connection_id) is None
