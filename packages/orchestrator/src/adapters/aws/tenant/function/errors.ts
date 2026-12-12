// The function shape's typed errors (MOTIR-10008). Like the seam's, none carries
// an AWS message or a variable's value: each names the function, the variable or
// AWS's error code. A stack that ends failed is the seam's `StackFailedError`.

/** A rollback was asked for with no version to roll back to. */
export class NoPreviousFunctionVersionError extends Error {
  readonly code = 'AWS_NO_PREVIOUS_FUNCTION_VERSION' as const;
  constructor(readonly functionName: string) {
    super(`Function ${functionName} has no previous version to roll back to.`);
    this.name = 'NoPreviousFunctionVersionError';
  }
}

/** `live` did not settle on its version within its bound (MOTIR-12793): Lambda
 *  was still routing to the version it was moved off, or still allocating the
 *  provisioned concurrency on the new one. */
export class FunctionAliasSettleTimeoutError extends Error {
  readonly code = 'AWS_FUNCTION_ALIAS_SETTLE_TIMEOUT' as const;
  constructor(
    readonly operation: string,
    readonly functionName: string,
  ) {
    super(`The ${operation} of function ${functionName} did not settle on its version in time.`);
    this.name = 'FunctionAliasSettleTimeoutError';
  }
}

/** Lambda gave up allocating the provisioned concurrency on the version `live`
 *  was moved to, so the alias will keep routing to the version it left. */
export class FunctionAliasSettleFailedError extends Error {
  readonly code = 'AWS_FUNCTION_ALIAS_SETTLE_FAILED' as const;
  constructor(
    readonly operation: string,
    readonly functionName: string,
  ) {
    super(`The provisioned concurrency of function ${functionName} failed on ${operation}.`);
    this.name = 'FunctionAliasSettleFailedError';
  }
}

/** CloudWatch did not answer a release's usage; nothing was destroyed. */
export class FunctionUsageReadError extends Error {
  readonly code = 'AWS_FUNCTION_USAGE_UNREADABLE' as const;
  constructor(
    readonly functionName: string,
    readonly awsCode: string,
  ) {
    super(`The usage of function ${functionName} could not be read (${awsCode}).`);
    this.name = 'FunctionUsageReadError';
  }
}

/** A release variable that no environment can carry, named — never its value. */
export class ReleaseVariableInvalidError extends Error {
  readonly code = 'AWS_RELEASE_VARIABLE_INVALID' as const;
  constructor(
    readonly variable: string,
    readonly reason: string,
  ) {
    super(`Release variable ${JSON.stringify(variable)} ${reason}.`);
    this.name = 'ReleaseVariableInvalidError';
  }
}
