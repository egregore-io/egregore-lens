//! Calls a function of the plugin the way Lens does, and measures it.
//!
//! call <function> <arguments as JSON> [--on-behalf-of <agent>] [--times <n>] [--at-once <n>]
//!
//! `--on-behalf-of` is still a call by the person at this computer, not one by the agent.
//! `#` in the arguments becomes the number of the call.

use std::path::Path;
use std::time::{Duration, Instant};

mod ipc;
use serde_json::Value;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let function = args.next().ok_or("which function?")?;
    let arguments = args.next().ok_or("which arguments?")?;
    let (mut agent, mut times, mut at_once) = (None, 1usize, 1usize);
    while let Some(option) = args.next() {
        let value = args.next().ok_or("the option has no value")?;
        match option.as_str() {
            "--on-behalf-of" => agent = Some(value),
            "--times" => times = value.parse()?,
            "--at-once" => at_once = value.parse()?,
            _ => return Err(format!("unknown option {option}").into()),
        }
    }
    let home = ipc::nexus_home()?;
    if times == 1 {
        let (took, answer) = call(&home, &function, &arguments, agent.as_deref(), 0);
        println!("{}", answer?);
        eprintln!("{:.2} ms", took.as_secs_f64() * 1000.0);
        return Ok(());
    }
    let start = Instant::now();
    let mut calls = std::thread::scope(|scope| {
        let lanes: Vec<_> = (0..at_once)
            .map(|lane| {
                let (home, function, arguments, agent) = (&home, &function, &arguments, &agent);
                scope.spawn(move || {
                    (lane..times)
                        .step_by(at_once)
                        .map(|number| call(home, function, arguments, agent.as_deref(), number))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        lanes
            .into_iter()
            .flat_map(|lane| lane.join().expect("a lane stopped"))
            .collect::<Vec<_>>()
    });
    let total = start.elapsed();
    let mut failures = std::collections::BTreeMap::<String, usize>::new();
    for (_, answer) in &calls {
        let failure = match answer {
            Ok(answer) => answer["refused"].as_str().map(str::to_owned),
            Err(err) => Some(err.to_string()),
        };
        if let Some(failure) = failure {
            *failures.entry(failure).or_default() += 1;
        }
    }
    calls.sort_by_key(|(took, _)| *took);
    let at = |share: usize| calls[(calls.len() - 1) * share / 100].0.as_secs_f64() * 1000.0;
    println!(
        "{times} calls, {at_once} at once: {:.0} ms in all; one call: fastest {:.2}, middle {:.2}, 95 of 100 under {:.2}, slowest {:.2} ms; failed {}",
        total.as_secs_f64() * 1000.0,
        at(0),
        at(50),
        at(95),
        at(100),
        failures.values().sum::<usize>(),
    );
    for (failure, count) in failures {
        println!("  {count} x {failure}");
    }
    Ok(())
}

fn call(
    home: &Path,
    function: &str,
    arguments: &str,
    agent: Option<&str>,
    number: usize,
) -> (Duration, nexus_lens::Result<Value>) {
    let arguments = arguments.replace('#', &number.to_string());
    let arguments = serde_json::from_str(&arguments).expect("the arguments are JSON");
    let start = Instant::now();
    let answer = ipc::call_plugin(home, function, &arguments, agent);
    (start.elapsed(), answer)
}
