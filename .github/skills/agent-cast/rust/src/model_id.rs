//! Splits a model id into family, version and date, and picks the newest of a family.

/// Version, then undated, then date: the order in which one model is newer than another.
type Rank = (Vec<u64>, bool, String);

pub struct ModelId {
    pub family: String,
    pub version: Vec<u64>,
    date: String,
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// Length of a trailing `-YYYYMMDD` or `-YYYY-MM-DD`.
fn date_suffix(id: &str) -> usize {
    let bytes = id.as_bytes();
    let tail = |len: usize| bytes.len().checked_sub(len).map(|at| &bytes[at..]);
    let matches = |len: usize, dash: &[usize]| {
        tail(len).is_some_and(|t| {
            t.iter().enumerate().all(|(i, b)| {
                if i == 0 || dash.contains(&i) {
                    *b == b'-'
                } else {
                    b.is_ascii_digit()
                }
            })
        })
    };
    if matches(11, &[5, 8]) {
        11
    } else if matches(9, &[]) {
        9
    } else {
        0
    }
}

pub fn parse(id: &str) -> ModelId {
    let (base, date) = id.split_at(id.len() - date_suffix(id));
    let mut words = Vec::new();
    let mut version = Vec::new();
    for token in base.split('-') {
        if token.split('.').all(digits) {
            version.extend(token.split('.').map(|n| n.parse().unwrap_or(u64::MAX)));
        } else {
            words.push(token);
        }
    }
    ModelId {
        family: words.join("-"),
        version,
        date: date.replace('-', ""),
    }
}

/// A missing version number is lowest; on the same version the undated id wins, then the later date,
/// then the first listed.
pub fn newest<'a>(family: &str, ids: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let mut best: Option<(&str, Rank)> = None;
    for id in ids {
        let parsed = parse(id);
        if !parsed.family.eq_ignore_ascii_case(family) {
            continue;
        }
        let key = (parsed.version, parsed.date.is_empty(), parsed.date);
        if best.as_ref().is_none_or(|(_, top)| key > *top) {
            best = Some((id, key));
        }
    }
    best.map(|(id, _)| id)
}
