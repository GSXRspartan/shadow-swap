//! `ootle-submarine` — offline commands only. Nothing here talks to a network or signs with a key it was not given.
//!
//!   ootle-submarine spec <escrow-spec.json>        the escrow's key, condition root, leaf hashes and commitment
//!   ootle-submarine unspendable-key-input <hash>    the 64 uniform bytes (cross-check against the TypeScript client)

use std::{env, fs, process::ExitCode};

use ootle_submarine::codec::{Escrow, EscrowSpec, EscrowSummary, unspendable_key_input};

fn run(args: &[String]) -> Result<String, String> {
    match args {
        [cmd, path] if cmd == "spec" => {
            let json = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
            let spec: EscrowSpec = serde_json::from_str(&json).map_err(|e| format!("{path}: {e}"))?;
            let escrow = Escrow::from_spec(spec).map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&EscrowSummary::from(&escrow)).map_err(|e| e.to_string())
        },
        [cmd, hash] if cmd == "unspendable-key-input" => {
            unspendable_key_input(hash).map(hex::encode).map_err(|e| e.to_string())
        },
        _ => Err("usage: ootle-submarine spec <escrow-spec.json> | unspendable-key-input <transcript-hash>".into()),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        },
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        },
    }
}
