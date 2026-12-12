// What can stop a call, each with a reason the answer carries and, where the caller can do something about it, the
// words that say what.

/** An argument that cannot be used, refused here before anything was sent or listened to. */
export class Refused extends Error {
  constructor(reason, fix) {
    super(fix);
    this.reason = reason;
    this.fix = fix;
  }
}

/** Text that is not a card this version reads. */
export class NotUnderstood extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
