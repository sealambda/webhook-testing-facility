import type { Diagnostic, VerificationResult } from './types.ts'

/** A probe that saw a symptom, but could not reproduce the signature, sets one of these to `false`. */
function isProven({ details }: Diagnostic): boolean {
  return (
    details?.['exactMatch'] !== false &&
    details?.['recoveredWithSpaceSplit'] !== false &&
    details?.['validUnderSvix'] !== false
  )
}

/**
 * The one diagnostic that explains the verdict best: a proven sender bug, then an error, then a
 * warning. A `HINT` is therefore always a proven cause. A `VALID` result has none.
 *
 * The arrival time comes last of the errors: any webhook is too old some minutes after it was sent,
 * and that must not hide a signature that matches no key.
 */
export function findCause(
  result: Pick<VerificationResult, 'hints' | 'diagnostics'>,
): Diagnostic | undefined {
  const errors = result.diagnostics.filter((diag) => diag.severity === 'ERROR')
  return (
    result.hints.find(isProven) ??
    errors.find((diag) => !diag.code.startsWith('ARRIVAL_')) ??
    errors[0] ??
    result.diagnostics[0]
  )
}
