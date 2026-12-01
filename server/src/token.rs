//! Signed per-user tokens (ADR-006).
//!
//! A token binds one FoundryVTT user id to one room (the world id) until an
//! expiry time, signed with HMAC-SHA256 over a key shared by the SFU
//! (`MEDIASOUP_SIGNING_KEY`) and the GM's browser. Players never hold the key:
//! a GM client mints their token and sends it to them alone.
//!
//! Wire format: `v1.<payload>.<mac>`, where `payload` is the unpadded
//! base64url of the JSON `{"sub": userId, "room": roomId, "exp": unixSeconds}`
//! and `mac` is the unpadded base64url HMAC-SHA256 of the ASCII string
//! `v1.<payload>`. The module's TypeScript minter (`src/auth/token.ts`) must
//! produce byte-identical tokens; the shared test vector below pins that.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::hmac;
use serde::{Deserialize, Serialize};

const VERSION: &str = "v1";

/// Shortest signing key accepted, in bytes. HMAC-SHA256 keys shorter than the
/// 32-byte hash output weaken the MAC.
pub const MIN_KEY_LEN: usize = 32;

/// Seconds of clock skew tolerated between the GM's browser and the SFU.
pub const CLOCK_SKEW_SECS: u64 = 60;

/// What a valid token asserts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claims {
    /// FoundryVTT user id.
    pub sub: String,
    /// Room (FoundryVTT world id) the token is valid for.
    pub room: String,
    /// Expiry, Unix seconds.
    pub exp: u64,
}

/// Why a token was refused. Kept coarse on purpose: the reason is logged, the
/// client only learns that authentication failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TokenError {
    #[error("malformed token")]
    Malformed,
    #[error("unsupported token version")]
    Version,
    #[error("bad token signature")]
    Signature,
    #[error("token expired")]
    Expired,
    #[error("token is for another room")]
    WrongRoom,
    #[error("token is for another user")]
    WrongUser,
}

fn key(secret: &[u8]) -> hmac::Key {
    hmac::Key::new(hmac::HMAC_SHA256, secret)
}

/// Mint a token. The SFU itself never needs this outside tests; it is the
/// reference the TypeScript minter is checked against.
pub fn mint(secret: &[u8], claims: &Claims) -> String {
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).expect("claims serialize"));
    let signed = format!("{VERSION}.{payload}");
    let mac = hmac::sign(&key(secret), signed.as_bytes());
    format!("{signed}.{}", URL_SAFE_NO_PAD.encode(mac.as_ref()))
}

/// Verify a token's signature and expiry at `now` (Unix seconds) and return
/// its claims. The MAC is checked in constant time before the payload is
/// parsed, so unsigned input never reaches the JSON parser.
pub fn verify(secret: &[u8], token: &str, now: u64) -> Result<Claims, TokenError> {
    let mut parts = token.split('.');
    let (Some(version), Some(payload), Some(mac), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(TokenError::Malformed);
    };
    if version != VERSION {
        return Err(TokenError::Version);
    }
    let mac = URL_SAFE_NO_PAD
        .decode(mac)
        .map_err(|_| TokenError::Malformed)?;
    let signed_len = version.len() + 1 + payload.len();
    hmac::verify(&key(secret), &token.as_bytes()[..signed_len], &mac)
        .map_err(|_| TokenError::Signature)?;

    let json = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| TokenError::Malformed)?;
    let claims: Claims = serde_json::from_slice(&json).map_err(|_| TokenError::Malformed)?;
    if claims.sub.is_empty() || claims.room.is_empty() {
        return Err(TokenError::Malformed);
    }
    if claims.exp.saturating_add(CLOCK_SKEW_SECS) <= now {
        return Err(TokenError::Expired);
    }
    Ok(claims)
}

/// The identity an `authenticate` frame may take: the token's user, provided
/// the token is valid, names the room being joined, and agrees with the
/// `userId` the client claims (if it claims one).
pub fn authorize(
    secret: &[u8],
    token: &str,
    claimed_user: Option<&str>,
    room: &str,
    now: u64,
) -> Result<String, TokenError> {
    let claims = verify(secret, token, now)?;
    if claims.room != room {
        return Err(TokenError::WrongRoom);
    }
    match claimed_user {
        Some(user) if !user.is_empty() && user != claims.sub => Err(TokenError::WrongUser),
        _ => Ok(claims.sub),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &[u8] = b"0123456789abcdef0123456789abcdef";
    const NOW: u64 = 1_800_000_000;

    fn claims(exp: u64) -> Claims {
        Claims {
            sub: "user123".into(),
            room: "world-a".into(),
            exp,
        }
    }

    #[test]
    fn round_trips() {
        let token = mint(KEY, &claims(NOW + 3600));
        assert_eq!(verify(KEY, &token, NOW), Ok(claims(NOW + 3600)));
    }

    /// Shared with `tests/unit/auth/token.test.ts`: the TypeScript minter must
    /// produce exactly this string for the same key and claims.
    #[test]
    fn matches_the_cross_language_vector() {
        let token = mint(KEY, &claims(1_900_000_000));
        assert_eq!(token, CROSS_LANGUAGE_VECTOR);
        assert!(verify(KEY, CROSS_LANGUAGE_VECTOR, NOW).is_ok());
    }

    /// Computed independently with Python's `hmac` + `base64` modules.
    const CROSS_LANGUAGE_VECTOR: &str = "v1.eyJzdWIiOiJ1c2VyMTIzIiwicm9vbSI6IndvcmxkLWEiLCJleHAiOjE5MDAwMDAwMDB9.\
         SKvpzrvGtx-wpEWTUkMKObCC_86rT2sDd8EtyNlB-j8";

    #[test]
    fn rejects_another_key() {
        let token = mint(b"another-key-another-key-another!!", &claims(NOW + 60));
        assert_eq!(verify(KEY, &token, NOW), Err(TokenError::Signature));
    }

    #[test]
    fn rejects_a_tampered_payload() {
        let token = mint(KEY, &claims(NOW + 60));
        let forged_payload = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Claims {
                sub: "gm".into(),
                ..claims(NOW + 60)
            })
            .unwrap(),
        );
        let mac = token.rsplit('.').next().unwrap();
        let forged = format!("v1.{forged_payload}.{mac}");
        assert_eq!(verify(KEY, &forged, NOW), Err(TokenError::Signature));
    }

    #[test]
    fn rejects_expired_tokens_after_the_skew_allowance() {
        let token = mint(KEY, &claims(NOW));
        assert!(verify(KEY, &token, NOW + CLOCK_SKEW_SECS - 1).is_ok());
        assert_eq!(
            verify(KEY, &token, NOW + CLOCK_SKEW_SECS),
            Err(TokenError::Expired)
        );
    }

    #[test]
    fn rejects_malformed_input() {
        for bad in ["", "v1", "v1.a", "v1.a.b.c", "v1.!!.!!", "a.b.c"] {
            assert!(verify(KEY, bad, NOW).is_err(), "{bad:?}");
        }
        assert_eq!(verify(KEY, "v2.a.b", NOW), Err(TokenError::Version));
    }

    #[test]
    fn rejects_a_shared_secret_in_place_of_a_token() {
        assert_eq!(verify(KEY, "change-me", NOW), Err(TokenError::Malformed));
    }

    #[test]
    fn rejects_signed_claims_with_empty_identity() {
        let token = mint(
            KEY,
            &Claims {
                sub: String::new(),
                ..claims(NOW + 60)
            },
        );
        assert_eq!(verify(KEY, &token, NOW), Err(TokenError::Malformed));
    }

    #[test]
    fn authorize_takes_the_identity_from_the_token() {
        let token = mint(KEY, &claims(NOW + 60));
        for claimed in [Some("user123"), Some(""), None] {
            assert_eq!(
                authorize(KEY, &token, claimed, "world-a", NOW),
                Ok("user123".to_string()),
                "{claimed:?}"
            );
        }
    }

    /// The impersonation this module exists to stop: a valid token for one
    /// user cannot be used to claim another user's id.
    #[test]
    fn authorize_refuses_another_users_id() {
        let token = mint(KEY, &claims(NOW + 60));
        assert_eq!(
            authorize(KEY, &token, Some("victim"), "world-a", NOW),
            Err(TokenError::WrongUser)
        );
    }

    #[test]
    fn authorize_refuses_another_room() {
        let token = mint(KEY, &claims(NOW + 60));
        assert_eq!(
            authorize(KEY, &token, None, "world-b", NOW),
            Err(TokenError::WrongRoom)
        );
    }
}
