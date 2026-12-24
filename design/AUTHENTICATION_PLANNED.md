# Authentication: Planned Parts

**Status: design.** Nothing in this document is implemented. The contract that holds today is
[AUTHENTICATION.md](../AUTHENTICATION.md); section numbers below refer to it. The method key `sms-otp`
already exists in the Site authentication policy vocabulary (`src/lib/site-auth/contracts.ts`), but no
enrollment, challenge, or verification flow exists for it. E-mail codes are a second factor
(AUTHENTICATION.md, "Email codes").
Passkeys were planned here as section 1 and are implemented (AUTHENTICATION.md section 8); a passkey
proof for account linking (section 7) is still open.

## 2. SMS one-time codes

Delivery is a transport, not a trust authority. Core creates and validates the one-time challenge while the
configured SMS service only delivers it. Codes are short-lived, attempt-limited, single-use, and bound to
Site, user/workflow, and intended stage, as e-mail codes are. SMS OTP is normally second-factor or recovery
(section 5).

Still open for e-mail codes: as proof for adding another factor, as primary or recovery method, and a notice to
the old address after a member's address change.

## 3. Setup token for the first Site Admin

Besides `phis site admin`, the first Site Admin may be created through a single-use, short-lived setup
token produced by `phis-cli`. First-time setup is accepted only while the Site has no Admin and the token
is valid. It may bind a password, passkey, or validated external identity and must create the global user,
Site membership, and Core Admin role claim atomically. Bootstrap tokens follow AUTHENTICATION.md section 15: short-lived,
single-use, and invalid after successful consumption.

## 4. CLI emergency recovery

`phis-cli` owns emergency recovery under explicit operator authority: unlock an Admin, reset factors,
revoke sessions, enable or disable a Site user membership, or issue a new single-use bootstrap flow.
Today the CLI can grant and revoke the Site Admin role and set a Site user's password
(`phis site admin`, `phis site user`), and change Site and platform-operator state, but not a Site user's
membership state, factors, or sessions.
