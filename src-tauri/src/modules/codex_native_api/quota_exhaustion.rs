//! Provider-confirmed quota exhaustion is independent of transient throttling.
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

use super::{
    contract::{OfficialFallbackFailure, Route, ServiceError},
    deadline::{self, Deadline},
    lifecycle::{stopping_error, RequestTracker},
    server::AppState,
};

pub(super) fn code(value: &Value) -> Option<&'static str> {
    let error = super::diagnostics::error_object(value);
    [error.get("code"), error.get("type")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .find_map(|code| match code.trim() {
            "usage_limit_reached" => Some("usage_limit_reached"),
            "insufficient_quota" => Some("insufficient_quota"),
            "credit_balance_exhausted" => Some("credit_balance_exhausted"),
            "quota_exceeded" => Some("quota_exceeded"),
            "subscription_sharing_usage_limit_exceeded" => {
                Some("subscription_sharing_usage_limit_exceeded")
            }
            _ => None,
        })
}

pub(super) fn record<'a>(
    state: &'a AppState,
    tracker: &'a mut RequestTracker,
    route: &'a Route,
    code: &'static str,
    status: u16,
    retry_after: Option<Duration>,
    deadline: Deadline,
) -> BoxFuture<'a, Result<(), ServiceError>> {
    Box::pin(async move {
        if !tracker.mark_quota_exhausted(&route.account_id) {
            return Ok(());
        }
        let observation = async {
            if route.chatgpt_plan {
                let failure = OfficialFallbackFailure {
                    trigger_stage: "upstream",
                    status: 429,
                    code: code.into(),
                    message: None,
                    retry_after,
                };
                state
                    .host
                    .observe_official_failure(route, &route.model, &failure)
                    .await;
            } else {
                let effective_retry_after = if code == "credit_balance_exhausted" {
                    retry_after.or(Some(Duration::from_secs(1800)))
                } else {
                    retry_after
                };
                state
                    .host
                    .route_quota_exhausted(route, status, effective_retry_after)
                    .await;
            }
        };
        let mut stop = state.stop.clone();
        tokio::select! {
            _ = stop.wait() => Err(stopping_error()),
            result = deadline::timeout_at(deadline.cap(tokio::time::Instant::now() + state.options.request_timeout),
                observation) =>
                    result.map_err(|_| super::retry::total_timeout()),
        }?;
        tracker.mark_confirmed_quota_cooldown_recorded(&route.account_id);
        Ok(())
    })
}
