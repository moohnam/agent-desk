use url::Url;

pub fn accepted_link(url: &Url) -> bool {
    if url.scheme() != "agent-desk" || url.host_str() != Some("open") || !url.path().is_empty()
        || url.port().is_some() || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return false;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let keys = ["message", "source", "task", "event"];
    if pairs.len() != keys.len() || keys.iter().any(|key| pairs.iter().filter(|(name, _)| name == key).count() != 1) {
        return false;
    }
    let get = |key: &str| pairs.iter().find(|(name, _)| name == key).unwrap().1.as_ref();
    let identifier = |s: &str| !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b));
    let event = get("event");
    get("message") == "1"
        && identifier(get("source")) && identifier(get("task"))
        && !event.starts_with('0') && event.bytes().all(|b| b.is_ascii_digit())
        && event.parse::<u64>().is_ok_and(|id| id > 0 && id < 1_000_000_000_000)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_message_identifiers_without_hub_overrides() {
        let good = "agent-desk://open?message=1&source=workspace-uuid&task=task-uuid&event=42";
        assert!(accepted_link(&Url::parse(good).unwrap()));
        for bad in [good.replace("open?", "evil?"), good.replace("open?", "open/path?"),
            good.replace("open?", "user:secret@open?"), good.replace("event=42", "event=0"),
            good.replace("event=42", "event=1e2"),
            format!("{good}&hub=http://evil"), format!("{good}&token=secret"), format!("{good}&event=43"), format!("{good}#fragment")] {
            assert!(!accepted_link(&Url::parse(&bad).unwrap()), "{bad}");
        }
    }
}
