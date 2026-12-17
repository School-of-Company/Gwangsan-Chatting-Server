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
      expect(breaker.tryAcquire()).toBe(true);
      breaker.onTransientFailure();
      expect(breaker.isOpen()).toBe(false);
    }

    expect(breaker.tryAcquire()).toBe(true);
    breaker.onTransientFailure();
    expect(breaker.isOpen()).toBe(true);
    expect(breaker.tryAcquire()).toBe(false);

    now += 999;
    expect(breaker.tryAcquire()).toBe(false);
  });

  it('냉각이 끝나면 1건만 시험 호출을 허용하고, 실패 시 지수 백오프로 상한까지 늘린다', () => {
    let now = 1_000;
    const breaker = new RoomIdsCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      maxCooldownMs: 3_000,
      now: () => now,
    });

    breaker.onTransientFailure();
    breaker.onTransientFailure();
    expect(breaker.tryAcquire()).toBe(false);

    // 1차 냉각(1000ms) 만료 -> 정확히 1건만 시험 호출 허용
    now += 1_000;
    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.tryAcquire()).toBe(false);

    // 시험 호출 실패 -> 2차 냉각 2000ms
    breaker.onTransientFailure();
    now += 1_999;
    expect(breaker.tryAcquire()).toBe(false);
    now += 1;
    expect(breaker.tryAcquire()).toBe(true);

    // 시험 호출 실패 -> 3차 냉각 min(3000, 4000) = 3000ms (상한 적용)
    breaker.onTransientFailure();
    now += 2_999;
    expect(breaker.tryAcquire()).toBe(false);
    now += 1;
    expect(breaker.tryAcquire()).toBe(true);

    // 시험 호출 성공 -> 서킷 닫힘 및 백오프 초기화
    breaker.onSuccess();
    expect(breaker.isOpen()).toBe(false);
    expect(breaker.tryAcquire()).toBe(true);
  });

  it('4xx 오류는 실패로 누적하지 않으며, half-open 중 4xx 면 응답이 온 것이므로 서킷을 닫는다', () => {
    let now = 1_000;
    const breaker = new RoomIdsCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      now: () => now,
    });

    breaker.onClientError();
    breaker.onClientError();
    breaker.onClientError();
    expect(breaker.isOpen()).toBe(false);

    breaker.onTransientFailure();
    breaker.onTransientFailure();
    expect(breaker.isOpen()).toBe(true);

    now += 1_000;
    expect(breaker.tryAcquire()).toBe(true);
    breaker.onClientError();
    expect(breaker.isOpen()).toBe(false);
    expect(breaker.tryAcquire()).toBe(true);
  });
});
