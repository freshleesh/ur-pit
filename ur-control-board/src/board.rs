//! The board: manifest + supervisor + topic table -> module status, impact analysis, commands
//! and the bridge bandwidth planner. ROS-free; the ROS node feeds the topic table.

use crate::manifest::{Manifest, Module, PublishSpec, TopicSpec};
use crate::supervisor::{ProcState, ProcView, Supervisor};
use crate::topics::{TopicTable, TopicView};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Health {
    /// All provided topics at rate.
    Running,
    /// Started less than `grace_s` ago.
    Starting,
    /// Running but a required topic is missing.
    Blocked,
    /// Running, inputs fine, but a provided topic is slow or silent.
    Degraded,
    /// Exited with an error.
    Failed,
    /// Not running.
    Stopped,
    /// Not started by the board, but its topics are alive (someone else runs it).
    External,
    /// External module whose topics are silent.
    Offline,
    /// Being stopped.
    Stopping,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TopicHealth {
    Live,
    Slow,
    Stale,
    Never,
    /// Event topic (hz 0) or latched topic seen at least once.
    Ok,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopicStatus {
    pub topic: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub expected_hz: f64,
    pub hz: f64,
    pub bps: f64,
    pub health: TopicHealth,
    /// Module that provides it (for requirements).
    pub provider: Option<String>,
    pub history: Vec<f32>,
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModuleStatus {
    pub id: String,
    pub name: String,
    pub layer: String,
    pub description: String,
    pub nodes: Vec<String>,
    pub managed: bool,
    pub health: Health,
    pub proc: ProcView,
    pub provides: Vec<TopicStatus>,
    pub requires: Vec<TopicStatus>,
    /// Upstream of the motion command: stopping it stops the car.
    pub drives_car: bool,
    pub pending: Option<String>,
}

pub struct Board {
    pub manifest: Manifest,
    pub sup: Supervisor,
    pub topics: Arc<TopicTable>,
    token: String,
    commands: bool,
    bridge: Mutex<BTreeSet<String>>,
    bridge_file: Option<std::path::PathBuf>,
    pending: Mutex<BTreeMap<String, String>>,
    events: Mutex<Vec<Value>>,
    t0: Instant,
    pub host: String,
    action_sink: Mutex<Option<ActionSink>>,
    /// Last rate sent per topic on the lite stream (hysteresis).
    lite_sent: Mutex<BTreeMap<String, f64>>,
}

/// Publishes an action's message (the ROS side installs it).
pub type ActionSink = Box<dyn Fn(&PublishSpec) -> Result<(), String> + Send + Sync>;

fn topic_health(spec: Option<&TopicSpec>, v: Option<&TopicView>) -> TopicHealth {
    let Some(v) = v else { return TopicHealth::Never };
    if v.total == 0 {
        return TopicHealth::Never;
    }
    let (exp, latched) = spec.map_or((0.0, false), |s| (s.hz, s.latched));
    if latched || exp <= 0.0 {
        return TopicHealth::Ok;
    }
    let stale_after = (3.0 / exp).max(1.0);
    if v.age_s.unwrap_or(f64::INFINITY) > stale_after {
        return TopicHealth::Stale;
    }
    if v.hz >= 0.5 * exp {
        TopicHealth::Live
    } else {
        TopicHealth::Slow
    }
}

fn specs_latched(m: &Module, topic: &str) -> bool {
    m.provides.iter().any(|p| p.topic == topic && p.latched)
}

fn alive(h: TopicHealth) -> bool {
    matches!(h, TopicHealth::Live | TopicHealth::Slow | TopicHealth::Ok)
}

impl Board {
    pub fn new(manifest: Manifest, topics: Arc<TopicTable>, token: String, commands: bool,
               bridge_file: Option<std::path::PathBuf>, state_dir: std::path::PathBuf) -> Self {
        let mut sel = BTreeSet::new();
        if let Some(p) = &bridge_file {
            if let Ok(t) = std::fs::read_to_string(p) {
                if let Ok(v) = serde_json::from_str::<Vec<String>>(&t) {
                    sel.extend(v);
                }
            }
        }
        for m in &manifest.modules {
            for p in &m.provides {
                topics.declare(&p.topic, &p.ty);
            }
        }
        let host = std::fs::read_to_string("/etc/hostname").map(|s| s.trim().to_string()).unwrap_or_default();
        Self {
            manifest,
            sup: Supervisor::new(state_dir),
            topics,
            token,
            commands,
            bridge: Mutex::new(sel),
            bridge_file,
            pending: Mutex::new(BTreeMap::new()),
            events: Mutex::new(Vec::new()),
            t0: Instant::now(),
            host,
            action_sink: Mutex::new(None),
            lite_sent: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn commands_enabled(&self) -> bool {
        self.commands
    }

    pub fn check_token(&self, t: &str) -> bool {
        // Length-independent comparison of the bytes.
        let a = self.token.as_bytes();
        let b = t.as_bytes();
        let mut diff = a.len() ^ b.len();
        for i in 0..a.len().max(b.len()) {
            diff |= (*a.get(i).unwrap_or(&0) ^ *b.get(i).unwrap_or(&0)) as usize;
        }
        diff == 0
    }

    pub fn event(&self, level: &str, text: String) {
        let mut e = self.events.lock().unwrap();
        e.push(json!({"t": self.t0.elapsed().as_secs_f64(), "level": level, "text": text}));
        let n = e.len();
        if n > 200 {
            e.drain(0..n - 200);
        }
    }

    fn layer_index(&self, id: &str) -> usize {
        let m = self.manifest.module(id);
        m.and_then(|m| self.manifest.layers.iter().position(|l| l.id == m.layer)).unwrap_or(usize::MAX)
    }

    pub fn statuses(&self, views: &[TopicView]) -> Vec<ModuleStatus> {
        self.sup.poll();
        let tv: BTreeMap<&str, &TopicView> = views.iter().map(|v| (v.name.as_str(), v)).collect();
        let specs: BTreeMap<&str, &TopicSpec> = self.manifest.modules.iter()
            .flat_map(|m| m.provides.iter().map(|p| (p.topic.as_str(), p))).collect();
        let prov = self.manifest.providers();
        let motion = self.manifest.motion_module();
        let mut drives: BTreeSet<String> = BTreeSet::new();
        if let Some(mm) = &motion {
            drives.insert(mm.clone());
            drives.extend(self.manifest.upstream(mm));
        }
        let pending = self.pending.lock().unwrap().clone();
        self.manifest.modules.iter().map(|m| {
            let ts = |topic: &str, spec: Option<&TopicSpec>| {
                let v = tv.get(topic).copied();
                TopicStatus {
                    topic: topic.to_string(),
                    ty: spec.map(|s| s.ty.clone()).or_else(|| v.map(|v| v.ty.clone())).unwrap_or_default(),
                    expected_hz: spec.map_or(0.0, |s| s.hz),
                    hz: v.map_or(0.0, |v| v.hz),
                    bps: v.map_or(0.0, |v| v.bps),
                    health: topic_health(spec, v),
                    provider: prov.get(topic).cloned(),
                    history: v.map(|v| v.history.clone()).unwrap_or_default(),
                    text: v.and_then(|v| v.text.clone()),
                }
            };
            let provides: Vec<TopicStatus> = m.provides.iter().map(|p| ts(&p.topic, Some(p))).collect();
            let requires: Vec<TopicStatus> = m.requires.iter().map(|t| ts(t, specs.get(t.as_str()).copied())).collect();
            let proc = self.sup.view(&m.id);
            let health = self.health(m, &proc, &provides, &requires);
            ModuleStatus {
                id: m.id.clone(),
                name: m.name.clone(),
                layer: m.layer.clone(),
                description: m.description.clone(),
                nodes: m.nodes.clone(),
                managed: !m.launch.is_empty(),
                health,
                proc,
                provides,
                requires,
                drives_car: drives.contains(&m.id),
                pending: pending.get(&m.id).cloned(),
            }
        }).collect()
    }

    fn health(&self, m: &Module, proc: &ProcView, provides: &[TopicStatus], requires: &[TopicStatus]) -> Health {
        let rated: Vec<&TopicStatus> = provides.iter().filter(|t| t.expected_hz > 0.0).collect();
        let any_alive = provides.iter().any(|t| alive(t.health));
        // Event topics (no rate, not latched) only speak on change: not having seen one yet is fine.
        let all_up = provides.iter()
            .filter(|t| !(t.expected_hz <= 0.0 && t.health == TopicHealth::Never && !specs_latched(m, &t.topic)))
            .all(|t| matches!(t.health, TopicHealth::Live | TopicHealth::Ok))
            && (!provides.is_empty() || proc.state == ProcState::Running || m.launch.is_empty());
        let inputs_ok = requires.iter().all(|t| alive(t.health));
        if m.launch.is_empty() {
            return if provides.is_empty() || any_alive { Health::External } else { Health::Offline };
        }
        match proc.state {
            ProcState::Stopping => Health::Stopping,
            ProcState::Stopped | ProcState::Exited => {
                if !rated.is_empty() && rated.iter().any(|t| t.health == TopicHealth::Live) {
                    Health::External
                } else if proc.state == ProcState::Exited && proc.exit_code != Some(0) {
                    Health::Failed
                } else {
                    Health::Stopped
                }
            }
            ProcState::Running => {
                let young = proc.uptime_s.unwrap_or(0.0) < m.grace_s;
                // Inputs first: a fail-closed node keeps publishing (zeros) without its inputs.
                if young && !(all_up && inputs_ok) {
                    Health::Starting
                } else if !inputs_ok {
                    Health::Blocked
                } else if all_up {
                    Health::Running
                } else {
                    Health::Degraded
                }
            }
        }
    }

    fn active(h: Health) -> bool {
        matches!(h, Health::Running | Health::Starting | Health::Degraded | Health::Blocked | Health::External)
    }

    /// What happens if `id` stops (op "stop") or what it needs (op "start").
    pub fn impact(&self, op: &str, id: &str) -> Value {
        let views = self.topics.snapshot(false);
        let st = self.statuses(&views);
        let by: BTreeMap<&str, &ModuleStatus> = st.iter().map(|s| (s.id.as_str(), s)).collect();
        let name = |i: &str| self.manifest.module(i).map(|m| m.name.clone()).unwrap_or_else(|| i.to_string());
        match op {
            "stop" => {
                let lost = self.manifest.impact_of_stopping(&[id]);
                let affected: Vec<Value> = lost.iter()
                    .filter(|(m, _)| by.get(m.as_str()).map_or(false, |s| Self::active(s.health)))
                    .map(|(m, topics)| json!({"id": m, "name": name(m), "topics": topics}))
                    .collect();
                let motion = self.manifest.motion_module();
                let stops_car = motion.as_deref() == Some(id)
                    || affected.iter().any(|a| Some(a["id"].as_str().unwrap_or("")) == motion.as_deref());
                let cascade: Vec<String> = affected.iter()
                    .filter(|a| by.get(a["id"].as_str().unwrap_or("")).map_or(false, |s| s.managed))
                    .map(|a| a["id"].as_str().unwrap_or("").to_string()).collect();
                json!({"op": "stop", "id": id, "name": name(id), "affected": affected,
                       "stops_car": stops_car, "motion_topic": self.manifest.motion_topic, "cascade": cascade})
            }
            _ => {
                let m = self.manifest.module(id);
                let prov = self.manifest.providers();
                let missing: Vec<Value> = m.map(|m| m.requires.clone()).unwrap_or_default().iter()
                    .filter(|t| {
                        let p = prov.get(*t);
                        match p {
                            Some(p) => by.get(p.as_str()).map_or(true, |s| !Self::active(s.health)),
                            None => true,
                        }
                    })
                    .map(|t| json!({"topic": t, "provider": prov.get(t), "provider_name": prov.get(t).map(|p| name(p))}))
                    .collect();
                // Stopped managed modules upstream, root first.
                let mut chain: Vec<String> = self.manifest.upstream(id).into_iter()
                    .filter(|u| by.get(u.as_str()).map_or(false, |s| s.managed && !Self::active(s.health)))
                    .collect();
                chain.sort_by_key(|u| (self.layer_index(u), self.manifest.modules.iter().position(|m| &m.id == u)));
                json!({"op": "start", "id": id, "name": name(id), "missing": missing,
                       "chain": chain.iter().map(|c| json!({"id": c, "name": name(c)})).collect::<Vec<_>>()})
            }
        }
    }

    /// Runs a command on a worker thread; progress shows in `pending` and the event log.
    pub fn command(self: &Arc<Self>, id: &str, op: &str, with_deps: bool, cascade: bool) -> Result<(), String> {
        if !self.commands {
            return Err("commands are disabled on this board (read-only)".into());
        }
        let m = self.manifest.module(id).ok_or_else(|| format!("unknown module {id}"))?.clone();
        if m.launch.is_empty() {
            return Err(format!("{} is external: start and stop it where it runs", m.name));
        }
        if self.pending.lock().unwrap().contains_key(id) {
            return Err(format!("{} is busy", m.name));
        }
        let mut plan: Vec<(String, &'static str)> = Vec::new();
        match op {
            "start" => {
                if with_deps {
                    let imp = self.impact("start", id);
                    for c in imp["chain"].as_array().cloned().unwrap_or_default() {
                        plan.push((c["id"].as_str().unwrap_or("").to_string(), "start"));
                    }
                }
                plan.push((id.to_string(), "start"));
            }
            "stop" => {
                if cascade {
                    let imp = self.impact("stop", id);
                    let mut c: Vec<String> = imp["cascade"].as_array().cloned().unwrap_or_default()
                        .iter().filter_map(|v| v.as_str().map(String::from)).collect();
                    // Downstream first.
                    c.sort_by_key(|u| std::cmp::Reverse(self.layer_index(u)));
                    for u in c {
                        plan.push((u, "stop"));
                    }
                }
                plan.push((id.to_string(), "stop"));
            }
            "restart" => {
                plan.push((id.to_string(), "stop"));
                plan.push((id.to_string(), "start"));
            }
            _ => return Err(format!("unknown command {op}")),
        }
        {
            let mut p = self.pending.lock().unwrap();
            for (mid, o) in &plan {
                p.insert(mid.clone(), format!("{o}_queued"));
            }
        }
        let me = self.clone();
        std::thread::spawn(move || {
            for (mid, o) in plan {
                let Some(mm) = me.manifest.module(&mid).cloned() else { continue };
                me.pending.lock().unwrap().insert(mid.clone(), format!("{o}ping").replace("startping", "starting"));
                let r = if o == "start" {
                    let running = me.sup.view(&mid).state == ProcState::Running;
                    if running { Ok(()) } else { me.sup.start(&mid, &mm.launch).map(|_| ()) }
                } else {
                    let running = me.sup.view(&mid).state == ProcState::Running;
                    if running { me.sup.stop(&mid) } else { Ok(()) }
                };
                me.pending.lock().unwrap().remove(&mid);
                match r {
                    Ok(()) => me.event("info", format!("{}: {o}", mm.name)),
                    Err(e) => me.event("error", e),
                }
                if o == "start" {
                    // Give each module a moment before the next one in a chain.
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                }
            }
        });
        Ok(())
    }

    pub fn set_action_sink(&self, f: ActionSink) {
        *self.action_sink.lock().unwrap() = Some(f);
    }

    pub fn action(&self, id: &str) -> Result<(), String> {
        if !self.commands {
            return Err("commands are disabled on this board (read-only)".into());
        }
        let a = self.manifest.actions.iter().find(|a| a.id == id).ok_or_else(|| format!("unknown action {id}"))?;
        let g = self.action_sink.lock().unwrap();
        let f = g.as_ref().ok_or("actions need the ROS node (this board has no publisher)")?;
        let dt = std::time::Duration::from_secs_f64(1.0 / a.publish.hz.max(0.1));
        let mut r = Ok(());
        for i in 0..a.publish.times.max(1) {
            r = f(&a.publish);
            if r.is_err() {
                break;
            }
            if i + 1 < a.publish.times {
                std::thread::sleep(dt);
            }
        }
        // The stop message goes out even if sending failed half way.
        if let Some(stop) = &a.publish.stop_msg {
            let spec = PublishSpec { msg: stop.clone(), times: a.publish.stop_times, stop_msg: None, ..a.publish.clone() };
            for _ in 0..spec.times.max(1) {
                std::thread::sleep(dt);
                let _ = f(&spec);
            }
        }
        r?;
        self.event("info", format!("action: {}", a.name));
        Ok(())
    }

    pub fn set_bridge(&self, topics: Vec<String>) {
        let mut b = self.bridge.lock().unwrap();
        *b = topics.into_iter().collect();
        if let Some(p) = &self.bridge_file {
            let v: Vec<&String> = b.iter().collect();
            let _ = std::fs::write(p, serde_json::to_string_pretty(&v).unwrap_or_default());
        }
    }

    pub fn autostart(self: &Arc<Self>) {
        let ids: Vec<String> = self.manifest.modules.iter()
            .filter(|m| m.autostart && !m.launch.is_empty()).map(|m| m.id.clone()).collect();
        self.autostart_ids(ids);
    }

    /// Starts these modules (and nothing else), in layer order; running ones are left alone.
    pub fn autostart_ids(self: &Arc<Self>, ids: Vec<String>) {
        let mut ids: Vec<String> = ids.into_iter().filter(|i| self.manifest.module(i).is_some_and(|m| !m.launch.is_empty())).collect();
        ids.sort_by_key(|u| self.layer_index(u));
        let me = self.clone();
        std::thread::spawn(move || {
            for id in ids {
                let _ = me.command(&id, "start", false, false);
                while me.pending.lock().unwrap().contains_key(&id) {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
            }
        });
    }

    pub fn shutdown(&self) {
        let mut ids: Vec<String> = self.manifest.modules.iter().map(|m| m.id.clone()).collect();
        ids.sort_by_key(|u| std::cmp::Reverse(self.layer_index(u)));
        self.sup.stop_all(&ids);
    }

    /// What does not change while the board runs: modules, layers, edges, actions. A viewer
    /// fetches it once per connection; `lite()` then carries only the live values.
    pub fn static_info(&self) -> Value {
        let motion = self.manifest.motion_module();
        let mut drives: BTreeSet<String> = BTreeSet::new();
        if let Some(mm) = &motion {
            drives.insert(mm.clone());
            drives.extend(self.manifest.upstream(mm));
        }
        let modules: Vec<Value> = self.manifest.modules.iter().map(|m| json!({
            "id": m.id, "name": m.name, "layer": m.layer, "description": m.description, "nodes": m.nodes,
            "managed": !m.launch.is_empty(), "drives_car": drives.contains(&m.id),
            "provides": m.provides, "requires": m.requires,
        })).collect();
        let edges: Vec<Value> = self.manifest.edges().iter().map(|(p, c, t)| json!({"from": p, "to": c, "topic": t})).collect();
        json!({
            "board": self.manifest.board, "mode": self.manifest.mode, "host": self.host,
            "motion_topic": self.manifest.motion_topic, "layers": self.manifest.layers,
            "modules": modules, "edges": edges, "actions": self.manifest.actions, "links": self.manifest.links,
            "commands": self.commands, "token_required": !self.token.is_empty(),
        })
    }

    /// Live values only, small and coarse, for viewers on a radio link: per module the health,
    /// the measured rate of each provided topic (quantized, so jitter does not cause messages)
    /// and whether each required topic is alive. A few hundred bytes; sent only when it changes.
    pub fn lite(&self) -> Value {
        fn q(hz: f64) -> f64 {
            if hz >= 20.0 { (hz / 5.0).round() * 5.0 } else if hz >= 5.0 { hz.round() } else { (hz * 10.0).round() / 10.0 }
        }
        let views = self.topics.snapshot(false);
        let st = self.statuses(&views);
        // Event and latched topics: 1 = alive, 0 = not (their "rate" means nothing).
        // Rated topics: keep the last value sent unless it moved by more than 25 %. The board's
        // health decisions use the exact rates; the viewer only shows them.
        let mut sent = self.lite_sent.lock().unwrap();
        let mut rate = |t: &TopicStatus| -> f64 {
            if t.expected_hz <= 0.0 {
                return f64::from(u8::from(alive(t.health)));
            }
            let v = q(t.hz);
            let e = sent.entry(t.topic.clone()).or_insert(v);
            if (v - *e).abs() > 0.25 * e.max(1.0) || (v == 0.0) != (*e == 0.0) {
                *e = v;
            }
            *e
        };
        let mods: Vec<Value> = st.iter().map(|m| {
            let mut o = json!({"id": m.id, "h": m.health,
                "pr": m.provides.iter().map(|t| rate(t)).collect::<Vec<_>>(),
                "rq": m.requires.iter().map(|t| u8::from(alive(t.health))).collect::<Vec<_>>()});
            if let Some(p) = &m.pending { o["p"] = json!(p); }
            if m.proc.adopted { o["ad"] = json!(1); }
            if let Some(t) = m.provides.iter().find_map(|t| t.text.clone()) { o["tx"] = json!(t); }
            o
        }).collect();
        drop(sent);
        let full = self.state(false);
        let ev = self.events.lock().unwrap();
        json!({"m": mods, "mo": {"ok": full["motion"]["live"], "fl": full["motion"]["commands_flowing"], "br": full["motion"]["broken"], "hold": full["motion"]["holding"]},
               "ev": ev.len(), "last": ev.last().map(|e| e["text"].clone())})
    }

    /// Full state for the UI.
    pub fn state(&self, push_history: bool) -> Value {
        let views = self.topics.snapshot(push_history);
        let st = self.statuses(&views);
        let by: BTreeMap<&str, &ModuleStatus> = st.iter().map(|s| (s.id.as_str(), s)).collect();
        let edges: Vec<Value> = self.manifest.edges().iter().map(|(p, c, t)| {
            let live = by.get(p.as_str()).and_then(|s| s.provides.iter().find(|x| &x.topic == t))
                .map_or(false, |x| alive(x.health));
            let hz = by.get(p.as_str()).and_then(|s| s.provides.iter().find(|x| &x.topic == t)).map_or(0.0, |x| x.hz);
            json!({"from": p, "to": c, "topic": t, "live": live, "hz": hz})
        }).collect();
        let sel = self.bridge.lock().unwrap().clone();
        let topics: Vec<Value> = views.iter().map(|v| json!({
            "name": v.name, "type": v.ty, "hz": v.hz, "bps": v.bps, "msg_bytes": v.msg_bytes,
            "age_s": v.age_s, "selected": sel.contains(&v.name), "history": v.history,
            "provider": self.manifest.providers().get(&v.name),
        })).collect();
        let bridge_bps: f64 = views.iter().filter(|v| sel.contains(&v.name)).map(|v| v.bps).sum();
        let motion = self.manifest.motion_module();
        // The drive chain is healthy when every module on it (the command module and everything
        // upstream) runs with all its inputs. The command topic alone says little: a fail-closed
        // gate keeps publishing zeros, and a controller that lost its pose may keep publishing
        // commands from stale state (seen on racestack, 2026-11-24).
        let chain: Vec<&ModuleStatus> = st.iter().filter(|s| s.drives_car).collect();
        let broken: Vec<String> = chain.iter()
            .filter(|s| !matches!(s.health, Health::Running | Health::External | Health::Degraded | Health::Starting))
            .map(|s| s.name.clone()).collect();
        let motion_ok = motion.is_some() && broken.is_empty();
        // The command module itself is short of input: a fail-closed gate then publishes zeros, so
        // what still flows is "stop". Only an upstream break with a healthy gate is the dangerous case.
        let holding = motion.as_deref().and_then(|m| by.get(m))
            .is_some_and(|s| matches!(s.health, Health::Blocked));
        let flowing = motion.as_deref().and_then(|m| by.get(m)).map_or(false, |s| {
            s.provides.iter().any(|t| Some(&t.topic) == self.manifest.motion_topic.as_ref() && t.health == TopicHealth::Live)
        });
        json!({
            "board": self.manifest.board,
            "mode": self.manifest.mode,
            "host": self.host,
            "uptime_s": self.t0.elapsed().as_secs_f64(),
            "commands": self.commands,
            "token_required": !self.token.is_empty(),
            "layers": self.manifest.layers,
            "modules": st,
            "edges": edges,
            "topics": topics,
            "bridge": {"selected": sel, "bps": bridge_bps},
            "motion": {"topic": self.manifest.motion_topic, "module": motion, "live": motion_ok,
                       "commands_flowing": flowing, "broken": broken, "holding": holding},
            "events": self.events.lock().unwrap().clone(),
            "actions": self.manifest.actions,
            "links": self.manifest.links,
        })
    }
}
