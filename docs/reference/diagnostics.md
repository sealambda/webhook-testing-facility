# Diagnostics

What the verifier reports about a webhook. The inspector, the playground and the
API use the same codes.

## Verdicts

| Verdict               | Meaning                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| `VALID`               | A `v1` or `v1a` signature matches a key, and nothing is wrong.                         |
| `VALID_WITH_WARNINGS` | A signature matches, but at least one diagnostic is a warning.                         |
| `INVALID`             | At least one diagnostic is an error. The signature itself can still match a key.       |
| `UNVERIFIED_NO_KEYS`  | No signing secret is set, so the signature was not checked. The headers have no error. |

A hint never changes the verdict.

## Rotation states

Which keys matched a signature.
[Configuration](configuration.md#signing-secrets) explains the status of a key.

| State                   | Matching keys                                 |
| ----------------------- | --------------------------------------------- |
| `NONE`                  | None                                          |
| `SINGLE_ACTIVE`         | Only active keys                              |
| `DUAL_ROTATION_HEALTHY` | An active key, and a retiring or a staged key |
| `RETIRING_ONLY`         | A retiring key, and no active key             |
| `STAGED_READY`          | Only staged keys                              |

## Clock skew

Skew is the time of the clock minus `webhook-timestamp`, in seconds. The
tolerance is 300 seconds in both directions.

- **Arrival skew** uses the time of arrival. It is the only skew that counts
  toward the verdict, and it never changes.
- **Live skew** uses the current time. The inspector shows it as **Replay now**.
  It says whether a strict receiver would still accept the same request.

## Hints

WTF looks for these sender mistakes only when the verdict is `INVALID`.

| Code                                   | What the sender did                                                                                | Fix                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `KEY_ENCODING_LITERAL_UTF8_HINT`       | Used the text of the secret as the key, with or without `whsec_`.                                  | Remove `whsec_`, then Base64-decode the rest to get the key.                     |
| `BODY_RESERIALIZED_HINT`               | Signed compact JSON, but sent other bytes.                                                         | Serialize the body once. Sign and send the same bytes.                           |
| `BODY_WHITESPACE_MISMATCH_HINT`        | Signed the body with other line breaks, or without the byte order mark that it sent.               | Sign and send the same bytes. Check what an editor or a proxy changes.           |
| `SIGNED_WITHOUT_METADATA_HINT`         | Signed the body alone.                                                                             | Sign `<webhook-id>.<webhook-timestamp>.<body>`.                                  |
| `SIGNED_CONTENT_FORMAT_HINT`           | Joined the ID, the timestamp and the body in another way, or signed seconds and sent milliseconds. | Sign `<webhook-id>.<webhook-timestamp>.<body>`, with the values of the headers.  |
| `SIGNATURE_BASE64URL_OR_UNPADDED_HINT` | Used `-` and `_` in the Base64, or left out its `=` padding.                                       | Use standard Base64 with padding.                                                |
| `SIGNATURE_WRONG_PREFIX_HINT`          | Wrote `v1=<sig>` or `v1a=<sig>`, or sent the signature without a version.                          | Send `v1,<sig>` or `v1a,<sig>`.                                                  |
| `SIGNATURE_HEX_ENCODING_HINT`          | Sent the signature as hexadecimal characters, 64 for `v1` or 128 for `v1a`.                        | Encode the signature as Base64.                                                  |
| `SIGNATURE_COMMA_DELIMITED_SUSPECTED`  | Separated several signatures with a comma and no space.                                            | Send one header with a space between the signatures: `v1,<sig> v1,<sig>`.        |
| `LEGACY_SVIX_HEADERS_DETECTED`         | Sent `svix-id`, `svix-timestamp` or `svix-signature`.                                              | Rename the headers to `webhook-id`, `webhook-timestamp` and `webhook-signature`. |
| `TIMESTAMP_MILLISECONDS_DETECTED`      | Sent the timestamp in milliseconds.                                                                | Divide by 1000 and send whole seconds.                                           |

The first seven appear only when the mistake reproduces the signature, so they
are proven. All but the first also work for `v1a`. The hex, comma and Svix hints
can also report a symptom that does not reproduce it. The field `exactMatch`,
`recoveredWithSpaceSplit` or `validUnderSvix` in `details` is then `false`, and
the inspector does not name the hint as the cause.

## Errors and warnings

A single error makes the verdict `INVALID`.

### Headers

| Code                          | Severity         | Meaning                                                                                                                                                          |
| ----------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MISSING_WEBHOOK_ID`          | Error            | There is no `webhook-id` header.                                                                                                                                 |
| `MISSING_WEBHOOK_TIMESTAMP`   | Error            | There is no `webhook-timestamp` header.                                                                                                                          |
| `MISSING_WEBHOOK_SIGNATURE`   | Error            | There is no `webhook-signature` header.                                                                                                                          |
| `EMPTY_WEBHOOK_ID`            | Error            | The `webhook-id` header is empty.                                                                                                                                |
| `DUPLICATE_WEBHOOK_ID`        | Error or warning | The header is repeated: an error with different values, otherwise a warning.                                                                                     |
| `DUPLICATE_WEBHOOK_TIMESTAMP` | Error or warning | The header is repeated: an error with different values, otherwise a warning.                                                                                     |
| `DUPLICATE_WEBHOOK_SIGNATURE` | Warning          | The header is repeated, or its signatures are separated with a comma and a space. The verifier checks all of them, but a strict receiver can reject the webhook. |

`DUPLICATE_WEBHOOK_ID` and `DUPLICATE_WEBHOOK_TIMESTAMP` appear only in the
playground. For a received webhook, the Workers runtime has already joined a
repeated header into one value, with a comma and a space. A repeated ID or
timestamp is then one wrong value, so the webhook is `INVALID`. The verifier can
separate signatures again, because no signature contains a comma followed by a
space.

### Timestamp

| Code                          | Severity | Meaning                                                                                                                                          |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `INVALID_TIMESTAMP_FORMAT`    | Error    | The timestamp is not a whole number of Unix seconds. `details.form` says what it is, such as `comma_separated_duplicates` for a repeated header. |
| `TIMESTAMP_NON_STRICT_FORMAT` | Warning  | The timestamp has leading zeros, which a strict receiver can refuse.                                                                             |
| `ARRIVAL_TIMESTAMP_EXPIRED`   | Error    | The timestamp was more than 300 seconds old on arrival.                                                                                          |
| `ARRIVAL_TIMESTAMP_FUTURE`    | Error    | The timestamp was more than 300 seconds in the future on arrival.                                                                                |
| `REPLAY_STALENESS_WARNING`    | Warning  | The webhook arrived in time but is too old now. Only code that calls the verifier with a later `nowMs` gets it.                                  |

### Signature

`INVALID_SIGNATURE_BASE64` and `MALFORMED_SIGNATURE_TOKEN` are warnings when the
header also has a well-formed `v1` or `v1a` signature.

| Code                            | Severity         | Meaning                                                                                        |
| ------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| `NO_V1_SIGNATURE_FOUND`         | Error            | The header has no `v1` and no `v1a` signature.                                                 |
| `SIGNATURE_VERIFICATION_FAILED` | Error            | No signature matches a usable key. The message says if no key has the scheme of the signature. |
| `INVALID_SIGNATURE_BASE64`      | Error or warning | A `v1` or `v1a` signature is not standard Base64.                                              |
| `MALFORMED_SIGNATURE_TOKEN`     | Error or warning | A part of the header does not have the form `<version>,<signature>`.                           |
| `UNKNOWN_SIGNATURE_VERSION`     | Warning          | A signature has another version, such as `v2a`. The verifier skips it.                         |

### Keys

| Code                       | Severity | Meaning                                                                                                            |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `NO_LOCAL_KEYS_CONFIGURED` | Warning  | The facility has no signing key.                                                                                   |
| `NO_USABLE_LOCAL_KEYS`     | Error    | Every key is malformed.                                                                                            |
| `INVALID_LOCAL_KEY_FORMAT` | Warning  | A key does not start with `whsec_` or `whpk_`, or the rest is not a key in standard Base64. The verifier skips it. |
| `RETIRING_KEY_ONLY_MATCH`  | Warning  | Only a retiring key matches. The sender does not sign with the active key yet.                                     |
| `STAGED_KEY_MATCHED`       | Warning  | Only a staged key matches. Make it active if the rotation is complete.                                             |
