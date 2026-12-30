use axum::{
    extract::{Request, State},
    http::{header::*, HeaderMap, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use kuritv_router::{MediaToken, HLS_ROUTE};
use ring::{digest, hmac};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use uuid::Uuid;

const COOKIE_NAME: &str = "kuritv_session";
const SESSION_TTL_SECS: u64 = 30 * 24 * 3600;

#[derive(Clone)]
pub struct AuthState {
    password_digest: Option<[u8; 32]>,
    signing_key: hmac::Key,
}

impl AuthState {
    pub fn new(password: Option<&str>, secret: Option<&str>) -> Self {
        let password_digest = password.map(|pw| {
            let hash = digest::digest(&digest::SHA256, pw.as_bytes());
            let mut out = [0u8; 32];
            out.copy_from_slice(hash.as_ref());
            out
        });
        let seed = secret
            .map(|s| s.as_bytes().to_vec())
            .or_else(|| password.map(|pw| format!("kuritv-session:{pw}").into_bytes()))
            .unwrap_or_else(|| Uuid::new_v4().as_bytes().to_vec());
        let signing_key = hmac::Key::new(hmac::HMAC_SHA256, &seed);
        Self {
            password_digest,
            signing_key,
        }
    }

    pub fn required(&self) -> bool {
        self.password_digest.is_some()
    }

    pub fn verify_password(&self, candidate: &str) -> bool {
        let Some(expected) = &self.password_digest else {
            return true;
        };
        let actual = digest::digest(&digest::SHA256, candidate.as_bytes());
        expected.ct_eq(actual.as_ref()).into()
    }

    pub fn issue_token(&self) -> String {
        let exp = now_secs().saturating_add(SESSION_TTL_SECS);
        let payload = format!("{exp:x}");
        let sig = hmac::sign(&self.signing_key, payload.as_bytes());
        format!("{payload}.{}", hex::encode(sig.as_ref()))
    }

    pub fn verify_token(&self, token: &str) -> bool {
        if !self.required() {
            return true;
        }
        let Some((payload, sig_hex)) = token.split_once('.') else {
            return false;
        };
        let Ok(exp) = u64::from_str_radix(payload, 16) else {
            return false;
        };
        if exp <= now_secs() {
            return false;
        }
        let Ok(sig) = hex::decode(sig_hex) else {
            return false;
        };
        hmac::verify(&self.signing_key, payload.as_bytes(), &sig).is_ok()
    }

    fn verified_query_token<'a>(&self, query: Option<&'a str>) -> Option<&'a str> {
        query?
            .split('&')
            .filter_map(|part| part.strip_prefix("token="))
            .find(|token| !token.is_empty())
            .filter(|token| self.verify_token(token))
    }

    fn authorized_headers(&self, headers: &HeaderMap) -> bool {
        bearer_token(headers).is_some_and(|token| self.verify_token(token))
            || cookie_token(headers).is_some_and(|token| self.verify_token(token))
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?;
    raw.strip_prefix("Bearer ").map(str::trim)
}

fn cookie_token(headers: &HeaderMap) -> Option<&str> {
    for header in headers.get_all(COOKIE) {
        let Ok(raw) = header.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let Some((key, val)) = pair.trim().split_once('=') else {
                continue;
            };
            if key.trim() == COOKIE_NAME {
                return Some(val.trim());
            }
        }
    }
    None
}

pub async fn require_auth(State(auth): State<AuthState>, mut req: Request, next: Next) -> Response {
    if !auth.required() || req.method() == axum::http::Method::OPTIONS {
        return next.run(req).await;
    }
    let path = req.uri().path();
    if matches!(
        path,
        "/api/health"
            | "/api/node"
            | "/api/auth/status"
            | "/api/auth/login"
            | "/api/auth/logout"
            | "/health"
            | "/node"
            | "/auth/status"
            | "/auth/login"
            | "/auth/logout"
    ) {
        return next.run(req).await;
    }
    if let Some(token) = auth.verified_query_token(req.uri().query()) {
        if matches!(
            path.strip_prefix("/api").unwrap_or(path),
            "/media" | HLS_ROUTE
        ) {
            let token = MediaToken(token.to_owned());
            req.extensions_mut().insert(token);
        }
    } else if !auth.authorized_headers(req.headers()) {
        return (StatusCode::UNAUTHORIZED, "需要节点访问密码").into_response();
    }
    next.run(req).await
}

#[derive(Serialize)]
pub struct AuthStatus {
    pub required: bool,
    pub authenticated: bool,
}

pub async fn status(State(auth): State<AuthState>, req: Request) -> impl IntoResponse {
    let authenticated = !auth.required()
        || auth.authorized_headers(req.headers())
        || auth.verified_query_token(req.uri().query()).is_some();
    Json(AuthStatus {
        required: auth.required(),
        authenticated,
    })
}

#[derive(Deserialize)]
pub struct LoginRequest {
    pub password: String,
}

#[derive(Serialize)]
pub struct LoginResponse {
    pub ok: bool,
    pub token: String,
}

pub async fn login(State(auth): State<AuthState>, Json(payload): Json<LoginRequest>) -> Response {
    if !auth.verify_password(&payload.password) {
        return (StatusCode::UNAUTHORIZED, "访问密码不正确").into_response();
    }
    let token = auth.issue_token();
    let cookie = format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}"
    );
    let mut response = Json(LoginResponse { ok: true, token }).into_response();
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(SET_COOKIE, val);
    }
    response
}

pub async fn logout() -> Response {
    let mut response = Json(serde_json::json!({ "ok": true })).into_response();
    response.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_static("kuritv_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"),
    );
    response
}
