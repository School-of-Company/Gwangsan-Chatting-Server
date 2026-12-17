export class CircuitOpenError extends Error {
  constructor() {
    super('방 ID 조회 서킷 브레이커 열림');
    this.name = 'CircuitOpenError';
  }
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  now?: () => number;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_BASE_COOLDOWN_MS = 1_000;
const DEFAULT_MAX_COOLDOWN_MS = 8_000;

/**
 * 프로세스 단위 방 ID 조회 서킷 브레이커.
 *
 * Spring 이 연속 5xx/타임아웃/네트워크 오류를 낼 때 냉각 구간 동안 호출을 차단해
 * 재연결 폭주가 장애 중인 Spring 으로 그대로 전달되지 않게 한다.
 * 냉각이 끝나면 1건만 시험 호출(half-open)하고 성공하면 닫는다.
 */
export class RoomIdsCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly now: () => number;

  private state: 'closed' | 'open' | 'half-open' = 'closed';
  private generation = 0;
  private consecutiveFailures = 0;
  private openCount = 0;
  private openedUntil = 0;
  private probeInFlight = false;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold =
      options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
    this.maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** 호출 허용 시 현재 세대(generation)를 반환하고, 차단 시 null 을 반환한다. */
  tryAcquire(): number | null {
    if (this.state === 'closed') {
      return this.generation;
    }
    if (this.state === 'open') {
      if (this.now() < this.openedUntil) {
        return null;
      }
      this.state = 'half-open';
      this.generation += 1;
      this.probeInFlight = true;
      return this.generation;
    }
    // half-open: 이미 시험 호출 1건이 진행 중이면 나머지는 차단한다.
    if (this.probeInFlight) {
      return null;
    }
    this.probeInFlight = true;
    return this.generation;
  }

  onSuccess(generation: number): void {
    if (generation !== this.generation) {
      return;
    }
    const wasNotClosed = this.state !== 'closed';
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openCount = 0;
    this.openedUntil = 0;
    this.probeInFlight = false;
    if (wasNotClosed) {
      this.generation += 1;
    }
  }

  onTransientFailure(generation: number): void {
    if (generation !== this.generation) {
      return;
    }
    if (this.state === 'half-open') {
      this.probeInFlight = false;
      this.openCount += 1;
      this.openWithBackoff();
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openCount = 1;
      this.openWithBackoff();
    }
  }

  /** 4xx 는 Spring 장애가 아니므로 실패로 누적하지 않는다. 시험 호출이었다면 응답을 받았으므로 닫는다. */
  onClientError(generation: number): void {
    if (generation !== this.generation) {
      return;
    }
    if (this.state === 'half-open') {
      this.onSuccess(generation);
    }
  }

  isOpen(): boolean {
    return this.state === 'open' && this.now() < this.openedUntil;
  }

  private openWithBackoff(): void {
    this.state = 'open';
    this.generation += 1;
    const cooldownMs = Math.min(
      this.maxCooldownMs,
      this.baseCooldownMs * 2 ** (this.openCount - 1),
    );
    this.openedUntil = this.now() + cooldownMs;
  }
}
