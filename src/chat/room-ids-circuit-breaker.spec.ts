import { RoomIdsCircuitBreaker } from './room-ids-circuit-breaker';

describe('RoomIdsCircuitBreaker', () => {
  it('연속 실패 임계치에 도달하면 냉각 동안 호출을 차단한다', () => {
    let now = 1_000;
    const breaker = new RoomIdsCircuitBreaker({
      failureThreshold: 3,
      baseCooldownMs: 1_000,
      maxCooldownMs: 4_000,
      now: () => now,
    });

    for (let i = 0; i < 2; i++) {
      const gen = breaker.tryAcquire();
      expect(gen).not.toBeNull();
      breaker.onTransientFailure(gen!);
      expect(breaker.isOpen()).toBe(false);
    }

    const thirdGen = breaker.tryAcquire();
    expect(thirdGen).not.toBeNull();
    breaker.onTransientFailure(thirdGen!);
    expect(breaker.isOpen()).toBe(true);
    expect(breaker.tryAcquire()).toBeNull();

    now += 999;
    expect(breaker.tryAcquire()).toBeNull();
  });

  it('냉각이 끝나면 1건만 시험 호출을 허용하고, 실패 시 지수 백오프로 상한까지 늘린다', () => {
    let now = 1_000;
    const breaker = new RoomIdsCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      maxCooldownMs: 3_000,
      now: () => now,
    });

    const g1 = breaker.tryAcquire()!;
    const g2 = breaker.tryAcquire()!;
    breaker.onTransientFailure(g1);
    breaker.onTransientFailure(g2);
    expect(breaker.tryAcquire()).toBeNull();

    // 1차 냉각(1000ms) 만료 -> 정확히 1건만 시험 호출 허용
    now += 1_000;
    const probe1 = breaker.tryAcquire();
    expect(probe1).not.toBeNull();
    expect(breaker.tryAcquire()).toBeNull();

    // 시험 호출 실패 -> 2차 냉각 2000ms
    breaker.onTransientFailure(probe1!);
    now += 1_999;
    expect(breaker.tryAcquire()).toBeNull();
    now += 1;
    const probe2 = breaker.tryAcquire();
    expect(probe2).not.toBeNull();

    // 시험 호출 실패 -> 3차 냉각 min(3000, 4000) = 3000ms (상한 적용)
    breaker.onTransientFailure(probe2!);
    now += 2_999;
    expect(breaker.tryAcquire()).toBeNull();
    now += 1;
    const probe3 = breaker.tryAcquire();
    expect(probe3).not.toBeNull();

    // 시험 호출 성공 -> 서킷 닫힘 및 백오프 초기화
    breaker.onSuccess(probe3!);
    expect(breaker.isOpen()).toBe(false);
    expect(breaker.tryAcquire()).not.toBeNull();
  });

  it('4xx 오류는 실패로 누적하지 않으며, half-open 중 4xx 면 응답이 온 것이므로 서킷을 닫는다', () => {
    let now = 1_000;
    const breaker = new RoomIdsCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      now: () => now,
    });

    const g0 = breaker.tryAcquire()!;
    breaker.onClientError(g0);
    breaker.onClientError(g0);
    breaker.onClientError(g0);
    expect(breaker.isOpen()).toBe(false);

    breaker.onTransientFailure(g0);
    breaker.onTransientFailure(g0);
    expect(breaker.isOpen()).toBe(true);

    now += 1_000;
    const probe = breaker.tryAcquire();
    expect(probe).not.toBeNull();
    breaker.onClientError(probe!);
    expect(breaker.isOpen()).toBe(false);
    expect(breaker.tryAcquire()).not.toBeNull();
  });

  it('이전 세대(generation)에서 시작된 요청의 늦은 결과는 상태를 바꾸지 않는다', () => {
    let now = 1_000;
    const breaker = new RoomIdsCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      maxCooldownMs: 8_000,
      now: () => now,
    });

    // closed 세대(0)에서 동시에 3건 시작
    const staleGen = breaker.tryAcquire()!;
    const g1 = breaker.tryAcquire()!;
    const g2 = breaker.tryAcquire()!;

    // 2건 실패로 서킷 1차 오픈 (냉각 1000ms)
    breaker.onTransientFailure(g1);
    breaker.onTransientFailure(g2);
    expect(breaker.isOpen()).toBe(true);

    // 1차 냉각 후 시험 호출 실패 -> 2차 오픈 (냉각 2000ms)
    now += 1_000;
    const probe1 = breaker.tryAcquire()!;
    breaker.onTransientFailure(probe1);

    // open 상태에서 이전 세대(0)의 늦은 실패/성공이 도착해도 openCount(2차 냉각 2000ms)를 건드리지 않는다
    breaker.onTransientFailure(staleGen);
    breaker.onSuccess(staleGen);
    now += 1_500;
    expect(breaker.isOpen()).toBe(true);
    expect(breaker.tryAcquire()).toBeNull();

    // 2차 냉각(2000ms) 만료 후 half-open 시험 호출 중 이전 세대 결과가 와도 무시한다
    now += 500;
    const probe2 = breaker.tryAcquire()!;
    breaker.onSuccess(staleGen);
    breaker.onTransientFailure(staleGen);
    breaker.onClientError(staleGen);
    expect(breaker.tryAcquire()).toBeNull();

    // 현재 세대 시험 호출 성공 -> 닫힘, 이후 이전 세대 실패도 무시한다
    breaker.onSuccess(probe2);
    breaker.onTransientFailure(staleGen);
    expect(breaker.isOpen()).toBe(false);
  });
});
