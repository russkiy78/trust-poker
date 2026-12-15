// SPDX-License-Identifier: MIT OR Apache-2.0
// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    trust_poker_desktop::run();
}
