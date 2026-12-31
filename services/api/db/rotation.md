# Master-key rotation

Keep the encrypted backup, previous application binary, fingerprint and corresponding key in separate controlled stores. Record key version and snapshot ID without key bytes. Restore into an isolated database with writes and outbound traffic stopped. Verify the snapshot fingerprint against the archived key before opening any row. Never try other keys after a failed tag.

Generate a distinct random 32-byte key. With writers stopped, lock system_settings and the encrypted rows. Use Rewrap for each media_api_keys.webhook_secret_encrypted and any additional encrypted columns in the deployed schema. Verify every result under the new key and compare plaintext only in memory. Update the fingerprint atomically with all rows. Abort on any mismatch. The v1 envelope version describes the format and stays unchanged.

Restart with the new secret, check readiness and callback signing, take a new backup and prove independent restores of both snapshots. If verification fails before reopening writes, restore the matching snapshot and old key together. Retain archived keys until all dependent backups have expired and restoration has been demonstrated. This is an offline procedure. Production rehearsal remains a release gate.
