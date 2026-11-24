//! The board manifest: the rules a stack follows to appear on the Control Board
//! (docs/CONTROL_BOARD.md). A stack is a set of modules. A module is a group of processes that
//! is started and stopped together, and it declares only topics:
//!
//! - `provides`: topics it publishes, with the rate it should reach,
//! - `requires`: topics it cannot work without.
//!
//! Every dependency arrow on the board is derived from those two lists (the provider of a
//! required topic is the module that provides it), so a stack never writes its graph by hand.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    /// Shown in the header, e.g. "racestack on the built-in simulator".
    pub board: String,
    /// `sim` or `real`: shown on the board so nobody confuses the two.
    #[serde(default)]
    pub mode: Option<String>,
    /// Layers from top (upstream) to bottom (downstream). Every module names one.
    pub layers: Vec<Layer>,
    pub modules: Vec<Module>,
    /// Values substituted for `${name}` in every launch command and argument.
    #[serde(default)]
    pub vars: BTreeMap<String, String>,
    /// The topic whose loss stops the car (the actuator command). Modules upstream of its
    /// provider are marked "drives the car".
    #[serde(default)]
    pub motion_topic: Option<String>,
    /// Buttons that publish one fixed message (e.g. "engage autodrive" in the simulator).
    #[serde(default)]
    pub actions: Vec<Action>,
    /// Buttons that open another tool, e.g. the UR Pitwall viewer through its `ur-pitwall://` link.
    #[serde(default)]
    pub links: Vec<Link>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Link {
    pub name: String,
    /// `${host}` becomes the host the page was opened from.
    pub url: String,
    /// Module the tool needs (started first, with its inputs, if it is not running).
    #[serde(default)]
    pub module: Option<String>,
    /// Command to run by hand where the link is not registered.
    #[serde(default)]
    pub command: Option<String>,
    /// How to register the link once on a laptop.
    #[serde(default)]
    pub setup: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Action {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub publish: PublishSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishSpec {
    pub topic: String,
    #[serde(rename = "type")]
    pub ty: String,
    /// The message as a YAML/JSON object (r2r untyped publisher format).
    pub msg: serde_json::Value,
    /// How many times to publish it, at `hz`.
    #[serde(default = "one")]
    pub times: u32,
    #[serde(default = "ten")]
    pub hz: f64,
    /// Sent after the last message, `stop_times` times at `hz` (e.g. a zero drive command, so a
    /// motor test always ends stopped).
    #[serde(default)]
    pub stop_msg: Option<serde_json::Value>,
    #[serde(default = "ten_u")]
    pub stop_times: u32,
}

fn ten_u() -> u32 {
    10
}

fn one() -> u32 {
    1
}
fn ten() -> f64 {
    10.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Layer {
    pub id: String,
    pub name: String,
    /// Not a column: its modules (tools such as a telemetry bridge) are shown apart.
    #[serde(default)]
    pub aside: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Module {
    pub id: String,
    pub name: String,
    pub layer: String,
    #[serde(default)]
    pub description: String,
    /// Command line (argv) that starts the module. Empty = external: the board only watches its
    /// topics and cannot start or stop it (e.g. an Isaac simulator or a sensor driver on the car).
    #[serde(default)]
    pub launch: Vec<String>,
    /// Node names inside the module, for the detail panel.
    #[serde(default)]
    pub nodes: Vec<String>,
    #[serde(default)]
    pub provides: Vec<TopicSpec>,
    #[serde(default)]
    pub requires: Vec<String>,
    /// Start this module when the board starts (managed modules only).
    #[serde(default)]
    pub autostart: bool,
    /// Seconds after start during which missing topics count as "starting", not "stalled".
    #[serde(default = "default_grace")]
    pub grace_s: f64,
}

fn default_grace() -> f64 {
    8.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopicSpec {
    pub topic: String,
    /// Full ROS type, e.g. `sensor_msgs/msg/LaserScan`. The ROS side subscribes with it.
    #[serde(rename = "type")]
    pub ty: String,
    /// Rate the topic should reach [Hz]. 0 = event topic (any message counts, no rate check).
    #[serde(default)]
    pub hz: f64,
    /// Published once and kept (transient local), like a map or a raceline.
    #[serde(default)]
    pub latched: bool,
}

impl Manifest {
    pub fn from_yaml(text: &str) -> Result<Self, String> {
        let mut m: Manifest = serde_yaml::from_str(text).map_err(|e| e.to_string())?;
        m.expand_vars();
        m.validate()?;
        Ok(m)
    }

    fn expand_vars(&mut self) {
        let vars = self.vars.clone();
        for m in &mut self.modules {
            for a in &mut m.launch {
                for (k, v) in &vars {
                    *a = a.replace(&format!("${{{k}}}"), v);
                }
            }
        }
    }

    /// Overrides `vars` from `key=value` strings and expands again (used by the command line).
    pub fn with_vars(text: &str, overrides: &[(String, String)]) -> Result<Self, String> {
        let mut m: Manifest = serde_yaml::from_str(text).map_err(|e| e.to_string())?;
        for (k, v) in overrides {
            m.vars.insert(k.clone(), v.clone());
        }
        m.expand_vars();
        m.validate()?;
        Ok(m)
    }

    pub fn validate(&self) -> Result<(), String> {
        let layers: Vec<&str> = self.layers.iter().map(|l| l.id.as_str()).collect();
        let mut ids = std::collections::BTreeSet::new();
        let mut providers: BTreeMap<&str, &str> = BTreeMap::new();
        for m in &self.modules {
            if !ids.insert(m.id.as_str()) {
                return Err(format!("module id {:?} is used twice", m.id));
            }
            if !layers.contains(&m.layer.as_str()) {
                return Err(format!("module {:?}: unknown layer {:?}", m.id, m.layer));
            }
            for p in &m.provides {
                if let Some(other) = providers.insert(p.topic.as_str(), m.id.as_str()) {
                    return Err(format!(
                        "topic {} is provided by both {:?} and {:?} (rule: one provider per topic)",
                        p.topic, other, m.id
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn module(&self, id: &str) -> Option<&Module> {
        self.modules.iter().find(|m| m.id == id)
    }

    /// Topic -> providing module.
    pub fn providers(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        for m in &self.modules {
            for p in &m.provides {
                out.insert(p.topic.clone(), m.id.clone());
            }
        }
        out
    }

    /// Dependency edges (provider, consumer, topic). Requirements with no provider are left out
    /// (they show as "no provider" on the consumer).
    pub fn edges(&self) -> Vec<(String, String, String)> {
        let prov = self.providers();
        let mut out = Vec::new();
        for m in &self.modules {
            for t in &m.requires {
                if let Some(p) = prov.get(t) {
                    if p != &m.id {
                        out.push((p.clone(), m.id.clone(), t.clone()));
                    }
                }
            }
        }
        out
    }

    /// Modules that stop working if `stopped` stop, transitively: a module is lost when one of
    /// its required topics comes only from a lost module. Returns (module, topics it loses).
    pub fn impact_of_stopping(&self, stopped: &[&str]) -> Vec<(String, Vec<String>)> {
        let prov = self.providers();
        let mut lost: std::collections::BTreeSet<String> = stopped.iter().map(|s| s.to_string()).collect();
        let mut out: Vec<(String, Vec<String>)> = Vec::new();
        loop {
            let mut grew = false;
            for m in &self.modules {
                if lost.contains(&m.id) {
                    continue;
                }
                let missing: Vec<String> = m
                    .requires
                    .iter()
                    .filter(|t| prov.get(*t).map_or(false, |p| lost.contains(p)))
                    .cloned()
                    .collect();
                if !missing.is_empty() {
                    lost.insert(m.id.clone());
                    out.push((m.id.clone(), missing));
                    grew = true;
                }
            }
            if !grew {
                return out;
            }
        }
    }

    /// Module that provides the motion topic (the last link before the actuator).
    pub fn motion_module(&self) -> Option<String> {
        let t = self.motion_topic.as_ref()?;
        self.providers().get(t).cloned()
    }

    /// Modules upstream of `id` (it depends on them, transitively), nearest first.
    pub fn upstream(&self, id: &str) -> Vec<String> {
        let edges = self.edges();
        let mut seen: Vec<String> = Vec::new();
        let mut frontier = vec![id.to_string()];
        while let Some(cur) = frontier.pop() {
            for (p, c, _) in &edges {
                if c == &cur && p != id && !seen.contains(p) {
                    seen.push(p.clone());
                    frontier.push(p.clone());
                }
            }
        }
        seen
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: &str = r#"
board: test
motion_topic: /cmd
layers: [{id: a, name: A}, {id: b, name: B}]
vars: {map: f}
modules:
  - {id: sim, name: Sim, layer: a, launch: [run, "map:=${map}"],
     provides: [{topic: /scan, type: sensor_msgs/msg/LaserScan, hz: 40}]}
  - {id: loc, name: Loc, layer: a, requires: [/scan],
     provides: [{topic: /odom, type: nav_msgs/msg/Odometry, hz: 40}]}
  - {id: plan, name: Plan, layer: b, requires: [/odom, /scan],
     provides: [{topic: /plan, type: std_msgs/msg/String}]}
  - {id: ctl, name: Ctl, layer: b, requires: [/plan],
     provides: [{topic: /cmd, type: std_msgs/msg/String, hz: 50}]}
  - {id: viz, name: Viz, layer: b, requires: [/nothing]}
"#;

    #[test]
    fn vars_edges_and_impact() {
        let m = Manifest::from_yaml(M).unwrap();
        assert_eq!(m.modules[0].launch, vec!["run", "map:=f"]);
        assert_eq!(m.edges().len(), 4);
        let imp = m.impact_of_stopping(&["loc"]);
        let ids: Vec<&str> = imp.iter().map(|(i, _)| i.as_str()).collect();
        assert_eq!(ids, vec!["plan", "ctl"]);
        assert_eq!(imp[0].1, vec!["/odom".to_string()]);
        assert_eq!(m.motion_module().as_deref(), Some("ctl"));
        let up = m.upstream("ctl");
        assert!(up.contains(&"plan".to_string()) && up.contains(&"loc".to_string()) && up.contains(&"sim".to_string()));
        assert!(m.impact_of_stopping(&["viz"]).is_empty());
    }

    #[test]
    fn one_provider_per_topic() {
        let bad = M.replace("provides: [{topic: /odom", "provides: [{topic: /scan");
        assert!(Manifest::from_yaml(&bad).unwrap_err().contains("provided by both"));
    }
}
