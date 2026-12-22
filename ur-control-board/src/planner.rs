//! Fixed JSON bridge to the offline planner. No caller-controlled executable or shell.
use serde_json::Value;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub fn call(action: &str, input: Value) -> Result<Value, String> {
    if !matches!(action, "catalog" | "map" | "import" | "start" | "status" | "cancel" | "preview" | "download" | "apply") {
        return Err("unknown planner action".into());
    }
    let mut child = Command::new("/usr/bin/python3")
        .args(["/work/global_planner/planner_cli.py", action])
        .env("PYTHONPATH", "/work/global_planner/python:/work/gap_mpcc_runtime/python")
        .env("PYTHONNOUSERSITE", "1").env("OPENBLAS_NUM_THREADS", "1").env("OMP_NUM_THREADS", "1")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|e| format!("planner unavailable: {e}"))?;
    let raw = serde_json::to_vec(&input).map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("planner stdin missing")?;
    let writer = std::thread::spawn(move || stdin.write_all(&raw));
    let stdout = child.stdout.take().ok_or("planner stdout missing")?;
    let reader = std::thread::spawn(move || {
        let mut raw = Vec::new();
        stdout.take(8 * 1024 * 1024).read_to_end(&mut raw).map(|_| raw)
    });
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() { break; }
        if Instant::now() > deadline {
            let _ = child.kill(); let _ = child.wait();
            return Err("planner API timed out; check job status".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    writer.join().map_err(|_| "planner writer failed")?.map_err(|e| e.to_string())?;
    let raw = reader.join().map_err(|_| "planner reader failed")?.map_err(|e| e.to_string())?;
    serde_json::from_slice(&raw).map_err(|e| format!("invalid planner response: {e}"))
}
