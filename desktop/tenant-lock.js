class TenantLock {
  constructor() {
    this.locked = true;
    this.reset();
  }

  reset() {
    this.count = 0;
    this.startedAt = null;
  }

  handle(input, now = performance.now()) {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return null;
    if (input.key !== 'Escape' || input.control || input.alt || input.meta || input.shift) {
      this.reset();
      return null;
    }
    if (this.startedAt === null || now - this.startedAt > 3000) {
      this.count = 0;
      this.startedAt = now;
    }
    this.count += 1;
    if (this.count < 4) return null;
    this.reset();
    if (this.locked) {
      this.locked = false;
      return 'unlock';
    }
    return 'quit';
  }
}

module.exports = { TenantLock };
