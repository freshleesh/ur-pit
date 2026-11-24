//! Live topic statistics. The ROS side (or the demo feeder) calls [`TopicTable::record`] for
//! every message it sees; the board reads rates and bandwidth from here.

use serde::Serialize;
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::time::Instant;

/// Rate window [s].
const WINDOW_S: f64 = 2.0;

#[derive(Default)]
struct Stat {
    ty: String,
    /// (arrival, bytes) inside the window.
    recent: VecDeque<(Instant, usize)>,
    last: Option<Instant>,
    total: u64,
    /// Rate history for sparklines (one value per snapshot, newest last).
    history: VecDeque<f32>,
    /// Last content of a text topic (std_msgs/String), if the feeder gives it.
    text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopicView {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub hz: f64,
    /// Payload bytes per second (serialized CDR size).
    pub bps: f64,
    /// Mean message size [bytes].
    pub msg_bytes: f64,
    /// Seconds since the last message (None = never seen).
    pub age_s: Option<f64>,
    pub total: u64,
    pub history: Vec<f32>,
    pub text: Option<String>,
}

pub struct TopicTable {
    t0: Instant,
    inner: Mutex<BTreeMap<String, Stat>>,
    last_history: Mutex<Option<Instant>>,
}

impl Default for TopicTable {
    fn default() -> Self {
        Self::new()
    }
}

impl TopicTable {
    pub fn new() -> Self {
        Self { t0: Instant::now(), inner: Mutex::new(BTreeMap::new()), last_history: Mutex::new(None) }
    }

    /// Registers a topic seen in the ROS graph (it shows up even before its first message).
    pub fn declare(&self, name: &str, ty: &str) {
        let mut g = self.inner.lock().unwrap();
        let s = g.entry(name.to_string()).or_default();
        if s.ty.is_empty() {
            s.ty = ty.to_string();
        }
    }

    pub fn record(&self, name: &str, bytes: usize) {
        self.record_at(name, bytes, Instant::now());
    }

    pub fn record_at(&self, name: &str, bytes: usize, now: Instant) {
        let mut g = self.inner.lock().unwrap();
        let s = g.entry(name.to_string()).or_default();
        s.recent.push_back((now, bytes));
        s.last = Some(now);
        s.total += 1;
        while let Some(&(t, _)) = s.recent.front() {
            if now.duration_since(t).as_secs_f64() > WINDOW_S {
                s.recent.pop_front();
            } else {
                break;
            }
        }
    }

    /// Current view of every topic; also appends one point to each sparkline.
    /// Keeps the last content of a text topic (shown on the board, cut to 160 characters).
    pub fn record_text(&self, name: &str, text: &str) {
        let mut g = self.inner.lock().unwrap();
        let s = g.entry(name.to_string()).or_default();
        s.text = Some(text.chars().take(160).collect());
    }

    /// Current view of every topic. Sparklines get one point per second, however often this is
    /// called; `push_history = false` never adds one.
    pub fn snapshot(&self, push_history: bool) -> Vec<TopicView> {
        let now = Instant::now();
        let push_history = push_history && {
            let mut l = self.last_history.lock().unwrap();
            let due = l.map_or(true, |t| now.duration_since(t).as_secs_f64() >= 0.95);
            if due {
                *l = Some(now);
            }
            due
        };
        let mut g = self.inner.lock().unwrap();
        let mut out = Vec::with_capacity(g.len());
        for (name, s) in g.iter_mut() {
            while let Some(&(t, _)) = s.recent.front() {
                if now.duration_since(t).as_secs_f64() > WINDOW_S {
                    s.recent.pop_front();
                } else {
                    break;
                }
            }
            let n = s.recent.len();
            // Rate over the window, but not over more time than the topic has existed.
            let span = WINDOW_S.min(now.duration_since(self.t0).as_secs_f64()).max(0.25);
            let hz = n as f64 / span;
            let bytes: usize = s.recent.iter().map(|&(_, b)| b).sum();
            let bps = bytes as f64 / span;
            if push_history {
                s.history.push_back(hz as f32);
                while s.history.len() > 60 {
                    s.history.pop_front();
                }
            }
            out.push(TopicView {
                name: name.clone(),
                ty: s.ty.clone(),
                hz,
                bps,
                msg_bytes: if n > 0 { bytes as f64 / n as f64 } else { 0.0 },
                age_s: s.last.map(|t| now.duration_since(t).as_secs_f64()),
                total: s.total,
                history: s.history.iter().copied().collect(),
                text: s.text.clone(),
            });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn rate_and_bandwidth() {
        let t = TopicTable::new();
        let start = Instant::now();
        std::thread::sleep(Duration::from_millis(300));
        for i in 0..40 {
            t.record_at("/scan", 1000, start + Duration::from_millis(i * 25));
        }
        let v = t.snapshot(true);
        assert_eq!(v.len(), 1);
        assert!(v[0].hz > 0.0 && v[0].msg_bytes == 1000.0);
        assert_eq!(v[0].history.len(), 1);
    }
}
