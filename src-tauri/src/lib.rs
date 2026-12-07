mod appimage;
mod asset_usages;
mod claude_code;
mod fs;
mod git;
mod lsp;
mod pty;
mod search;
mod system;
mod updates;
mod voxear;
mod walk;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch (from Unity, or a file opened in Explorer) goes to the open window instead.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            use tauri::{Emitter, Manager};
            let args = system::parse_args(argv.into_iter().skip(1), std::path::Path::new(&cwd));
            let _ = app.emit("open-args", args);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            system::record_install_path(app.handle());
            Ok(())
        })
        .manage(updates::UpdateState::default())
        .manage(lsp::LspState::default())
        .manage(pty::PtyState::default())
        .manage(voxear::VoxearState::default())
        .manage(claude_code::ClaudeCodeState::default())
        .manage(asset_usages::AssetUsagesState::default())
        .invoke_handler(tauri::generate_handler![
            fs::list_dir,
            fs::read_text,
            fs::write_text,
            fs::read_file,
            fs::write_file,
            fs::disk_stamps,
            fs::create_entry,
            fs::move_entry,
            fs::trash_entries,
            fs::create_dir,
            fs::path_state,
            fs::list_files,
            fs::find_type_definitions,
            search::search_project,
            search::replace_preview,
            search::replace_in_files,
            search::index_symbols,
            asset_usages::asset_usages,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_stop,
            system::which_program,
            system::open_external,
            system::open_path,
            system::reveal_path,
            system::open_in_terminal,
            system::write_temp,
            system::plugins_dir,
            system::startup_args,
            updates::list_releases,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            system::run_command,
            system::kill_command,
            system::refresh_path,
            system::copy_text,
            system::paste_text,
            system::debuggers_dir,
            system::bundled_path,
            system::copy_dir,
            system::remove_file,
            git::git,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            system::append_log,
            voxear::voxear_call,
            voxear::voxear_link,
            voxear::voxear_engine,
            claude_code::claude_code_start,
            claude_code::claude_code_stop,
            claude_code::claude_code_reply,
            claude_code::claude_code_notify,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Whisk")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                // Claude Code would otherwise offer a Whisk that's gone, until it notices.
                app.state::<claude_code::ClaudeCodeState>().shutdown();
            }
        });
}
