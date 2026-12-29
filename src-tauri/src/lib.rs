//! Kovra core library.
//!
//! Everything except `commands` is free of tauri types so it can be tested with plain `cargo test`.

// first: its tr! / trf! are then in scope in every module below
#[macro_use]
pub mod i18n;
pub mod agentapi;
pub mod appinfo;
pub mod branchops;
pub mod cfgwatch;
pub mod commands;
pub mod commands_ext;
pub mod detect;
pub mod envops;
pub mod envs;
pub mod events;
pub mod external;
pub mod git;
pub mod gitbranch;
pub mod gitconsole;
pub mod gitfile;
pub mod gitflow;
pub mod gitlog;
pub mod gitlogops;
pub mod gitmsg;
pub mod gitops;
pub mod gitpatch;
pub mod gitrebase;
pub mod gitremote;
pub mod gitshelf;
pub mod gitstash;
pub mod hints;
pub mod history;
pub mod launchers;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod model;
pub mod nearby;
pub mod notify;
pub mod outbound;
pub mod paths;
pub mod ports;
pub mod prepare;
pub mod shellops;
pub mod shells;
pub mod terminals;
pub mod updates;
pub mod process;
pub mod store;
pub mod supervisor;
pub mod tasks;
pub mod svcrun;
pub mod wtops;

use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent, WindowEvent};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseDecision {
    ExitNow,
    Ask,
    StopAndExit,
    MinimizeToTray,
}

fn decide_close(behavior: model::CloseBehavior, running_count: usize, unsaved: bool) -> CloseDecision {
    match behavior {
        model::CloseBehavior::MinimizeToTray => CloseDecision::MinimizeToTray,
        model::CloseBehavior::Ask => CloseDecision::Ask,
        model::CloseBehavior::StopAndExit if running_count > 0 || unsaved => CloseDecision::StopAndExit,
        model::CloseBehavior::StopAndExit => CloseDecision::ExitNow,
    }
}

/// Window close button: `MinimizeToTray` always hides to the tray; `Ask` always prompts;
/// `StopAndExit` stops running services gracefully before exiting (or exits immediately when idle), after a question when something is not saved.
fn on_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let app = window.app_handle().clone();
    let Some(state) = app.try_state::<commands::AppState>() else {
        return;
    };
    let behavior = state.store.load_settings().map(|s| s.close_behavior).unwrap_or_default();
    let summary = state.supervisor.running_summary();
    match decide_close(behavior, summary.count, commands::has_unsaved()) {
        CloseDecision::ExitNow => {}
        CloseDecision::Ask => {
            api.prevent_close();
            commands_ext::show_main_window(&app);
            let _ = app.emit("close-requested", summary);
        }
        CloseDecision::StopAndExit => {
            api.prevent_close();
            commands_ext::quit_requested(&app);
        }
        CloseDecision::MinimizeToTray => {
            api.prevent_close();
            let _ = window.hide();
        }
    }
}

/// The tray menu's items, kept to change their text when the language changes.
struct TrayItems {
    show: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

fn tray_texts() -> (&'static str, &'static str) {
    (tr!("显示 Kovra", "Show Kovra"), tr!("退出", "Quit"))
}

/// After the language setting changed: the tray menu in the new language.
pub fn refresh_tray_texts(app: &tauri::AppHandle) {
    if let Some(items) = app.try_state::<TrayItems>() {
        let (show, quit) = tray_texts();
        let _ = items.show.set_text(show);
        let _ = items.quit.set_text(quit);
    }
    // the menu bar is in the interface language too
    #[cfg(target_os = "macos")]
    macos::install_menu(app);
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let (show_text, quit_text) = tray_texts();
    let show = MenuItem::with_id(app, "show", show_text, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", quit_text, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    app.manage(TrayItems { show: show.clone(), quit: quit.clone() });
    #[cfg(target_os = "macos")]
    let icon = Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id("main")
        .icon(icon)
        .icon_as_template(true)
        .tooltip("Kovra")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => commands_ext::show_main_window(app),
            // same stop logic as closing the window
            "quit" => commands_ext::quit_requested(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                commands_ext::show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // started only to open something for the running Kovra
    #[cfg(windows)]
    if let Some(code) = shellops::open_helper() {
        std::process::exit(code);
    }
    #[cfg(target_os = "macos")]
    macos::import_login_path();
    let mut builder = tauri::Builder::default();
    // One window per data directory. A run with its own KOVRA_HOME (tests, a second profile) is a different
    // data directory and must not hand over to, or be turned away by, the instance that uses the default one
    // (KOVRA_SINGLE_INSTANCE=1 turns the guard on anyway: used to check it).
    if std::env::var_os("KOVRA_HOME").is_none() || std::env::var_os("KOVRA_SINGLE_INSTANCE").is_some() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            commands_ext::show_main_window(app);
        }));
    }
    // size, position and maximised state; never the visibility (a window hidden to the tray at exit must still show at start) and never
    // the native frame (the window draws its own title bar: a state saved before that must not bring the frame back).
    // Isolated runs keep their own state file so that they never overwrite the real one.
    let mut state = tauri_plugin_window_state::Builder::default().with_state_flags(
        tauri_plugin_window_state::StateFlags::all() - tauri_plugin_window_state::StateFlags::VISIBLE - tauri_plugin_window_state::StateFlags::DECORATIONS,
    );
    if std::env::var_os("KOVRA_HOME").is_some() {
        state = state.with_filename(".window-state.isolated.json");
    }
    let app = builder
        .plugin(state.build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let store = store::Store::from_env();
            // the language of the backend's texts (the tray menu below already uses it)
            i18n::apply(store.load_settings().map(|s| s.language).unwrap_or_default());
            let handle = tauri::async_runtime::block_on(async { tokio::runtime::Handle::current() });
            let sink = Arc::new(commands::TauriSink::new(app.handle().clone()));
            let supervisor = supervisor::Supervisor::new(store.clone(), sink.clone(), handle.clone());
            let tasks = tasks::TaskManager::new(sink);
            let terminals = supervisor.terminals().clone();
            // the scan of other programs' processes: every 3 s while the window is in front, every 15 s while it is hidden or minimised
            let window = app.handle().clone();
            supervisor.start_external_monitor(move || {
                window.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
            });
            // where the services' requests go: at the same cadence
            let window = app.handle().clone();
            supervisor.start_outbound_monitor(move || {
                window.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
            });
            supervisor.start_history();
            // CPU / memory sampling slows down while the window is hidden or minimised
            let watcher = app.handle().clone();
            std::thread::spawn(move || {
                loop {
                    let shown = watcher.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
                    process::stats::set_hidden(!shown);
                    std::thread::sleep(std::time::Duration::from_secs(1));
                }
            });
            // the local API of the `kovra` command line; without it the app works all the same
            match agentapi::start(supervisor.clone(), store.clone(), handle, env!("CARGO_PKG_VERSION")) {
                Ok(api) => {
                    app.manage(api);
                }
                Err(e) => eprintln!("{e}"),
            }
            app.manage(commands::AppState { store, supervisor, terminals, tasks });
            app.manage(updates::UpdateState::default());
            setup_tray(app)?;
            #[cfg(target_os = "macos")]
            {
                macos::install_menu(app.handle());
                macos::install_quit(app.handle());
                if let Some(w) = app.get_webview_window("main") {
                    macos::install(&w);
                }
            }
            // started at login with 「启动后留在托盘」: no window until the tray icon is clicked
            if let Some(w) = app.get_webview_window("main").filter(|_| appinfo::started_hidden()) {
                let _ = w.hide();
            }
            Ok(())
        })
        .on_menu_event(|_app, _event| {
            // the menu bar (the tray menu has its own handler)
            #[cfg(target_os = "macos")]
            macos::on_menu(_app, _event.id().as_ref());
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                on_close_requested(window, api);
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands_ext::open_url,
            commands_ext::show_system_menu,
            commands_ext::mac_glass_info,
            commands::system_language,
            commands::list_projects,
            commands::get_project,
            commands::create_project,
            commands::rename_project,
            commands::delete_project,
            commands::save_service,
            commands::add_repos,
            commands::add_service,
            commands::remove_service,
            commands::save_project_settings,
            commands::rescan_links,
            commands::service_options,
            commands::find_repos,
            commands::nearby_projects,
            commands::usage_history,
            commands::inspect_repo,
            commands::command_choices,
            commands::list_tasks,
            commands::run_task,
            commands::stop_task,
            commands::task_runs,
            commands::task_logs,
            commands::list_launchers,
            commands::launcher_service,
            commands::get_environments,
            commands::new_env_form,
            commands::create_env,
            commands::rename_env,
            commands::hide_env,
            commands::unhide_env,
            commands::delete_env,
            commands::set_member,
            commands::repo_worktrees,
            commands::list_branches,
            commands::switch_preflight,
            commands::switch_branch,
            commands::git_log,
            commands::git_log_authors,
            commands::git_log_facts,
            commands::git_log_unique,
            commands::git_tracked_paths,
            commands::git_pick,
            commands::git_reset_plan,
            commands::git_reset,
            commands::git_undo_commit,
            commands::git_reword,
            commands::git_check_tag_name,
            commands::git_tag_create,
            commands::git_rev_files,
            commands::git_compare_commits,
            commands::git_op_skip,
            commands::git_stash_list,
            commands::git_stash_files,
            commands::git_stash_push,
            commands::git_stash_apply,
            commands::git_stash_branch,
            commands::git_stash_drop,
            commands::git_stash_store,
            commands::git_stash_clear,
            commands::git_conflicts,
            commands::git_conflict_sides,
            commands::git_conflict_resolve,
            commands::git_file_view,
            commands::git_blame,
            commands::git_file_history,
            commands::git_file_restore,
            commands::git_rebase_plan,
            commands::git_rebase_plan_range,
            commands::git_range_count,
            commands::git_shelf_list,
            commands::git_shelf_create,
            commands::git_shelf_diff,
            commands::git_shelf_patch,
            commands::git_shelf_restore,
            commands::git_shelf_delete,
            commands::git_shelf_undelete,
            commands::git_shelf_rename,
            commands::git_patch_create,
            commands::git_patch_commits,
            commands::git_save_text,
            commands::git_read_text,
            commands::git_patch_check,
            commands::git_patch_apply,
            commands::git_apply_changes,
            commands::git_get_versions,
            commands::git_undo_apply,
            commands::git_message_history,
            commands::git_compare_paths,
            commands::git_rebase,
            commands::git_tags,
            commands::git_tag_remotes,
            commands::git_tag_delete,
            commands::git_tag_restore,
            commands::git_tag_push,
            commands::git_remotes,
            commands::git_remote_check,
            commands::git_remote_add,
            commands::git_remote_rename,
            commands::git_remote_set_url,
            commands::git_remote_remove,
            commands::git_commit_detail,
            commands::git_status,
            commands::git_file_diff,
            commands::git_write_file,
            commands::git_running,
            commands::git_discard,
            commands::git_delete_untracked,
            commands::git_ignore,
            commands::git_resolve,
            commands::git_last_commit,
            commands::git_commit,
            commands::git_sync,
            commands::git_cancel,
            commands::git_watch,
            commands::git_unwatch,
            commands::git_console,
            commands::git_console_clear,
            commands::git_branches,
            commands::git_check_branch_name,
            commands::git_resolve_ref,
            commands::git_checkout,
            commands::git_branch_rename,
            commands::git_branch_delete,
            commands::git_branch_restore,
            commands::git_remote_branch_delete,
            commands::git_update_branch,
            commands::git_update_project,
            commands::git_integrate,
            commands::git_op_abort,
            commands::git_op_continue,
            commands::git_push_preview,
            commands::git_push,
            commands::git_compare,
            commands::git_compare_worktree,
            commands::git_ref_diff,
            commands::missing_local_files,
            commands::sync_local_files,
            commands::preview_local_files,
            commands::scan_local_files,
            commands::copy_chosen_local_files,
            commands::start_env,
            commands::stop_env,
            commands::restart_env,
            commands::start_service,
            commands::stop_service,
            commands::restart_service,
            commands::list_external,
            commands::refresh_external,
            commands::kill_external,
            commands::take_over,
            commands::lookup_port,
            commands::get_logs,
            commands::ensure_service_terminal,
            commands::reset_service_command,
            commands::pin_service_command,
            commands::term_snapshot,
            commands::clear_logs,
            commands::log_file_path,
            commands::list_project_log_files,
            commands::read_log_file,
            commands::get_effective_config,
            commands::check_service_port,
            commands::set_service_port,
            commands_ext::project_file_path,
            commands_ext::open_config,
            commands::get_settings,
            commands::settings_notice,
            commands::save_settings,
            commands::running_summary,
            commands_ext::close_choice,
            commands_ext::tools_info,
            commands_ext::app_info,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            commands_ext::get_autostart,
            commands_ext::set_autostart,
            commands_ext::cli_info,
            commands_ext::cli_add_to_path,
            commands_ext::open_in,
            commands_ext::open_file_at,
            commands::list_shells,
            commands::create_terminal,
            commands::write_terminal,
            commands::resize_terminal,
            commands::close_terminal,
            commands::list_terminals,
            commands::quit_app,
            commands::set_unsaved,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|handle, event| {
        // macOS: a click on the Dock icon brings the window back (closed to the menu bar, or minimised)
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            commands_ext::show_main_window(handle);
        }
        // macOS: an exit without a code (the last window is gone) stops the services first, like the menu's 「退出 Kovra」 (which ends
        // with exit(0), a code, and passes). The Dock's 「退出」 does not come here: see `macos::install_quit`
        #[cfg(target_os = "macos")]
        if let RunEvent::ExitRequested { code: None, api, .. } = &event
            && handle.try_state::<commands::AppState>().is_some_and(|s| s.supervisor.running_summary().count > 0)
        {
            api.prevent_exit();
            commands_ext::quit_gracefully(handle);
        }
        // Services never outlive Kovra (on Windows the job objects guarantee it even on a crash).
        if let RunEvent::Exit = event {
            if let Some(api) = handle.try_state::<agentapi::ApiServer>() {
                api.remove_discovery_file();
            }
            if let Some(state) = handle.try_state::<commands::AppState>() {
                state.supervisor.kill_all_now();
                state.terminals.kill_all();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::CloseBehavior;

    #[test]
    fn close_decision_respects_setting() {
        assert_eq!(decide_close(CloseBehavior::MinimizeToTray, 0, true), CloseDecision::MinimizeToTray);
        assert_eq!(decide_close(CloseBehavior::MinimizeToTray, 2, false), CloseDecision::MinimizeToTray);
        assert_eq!(decide_close(CloseBehavior::Ask, 0, false), CloseDecision::Ask);
        assert_eq!(decide_close(CloseBehavior::Ask, 2, true), CloseDecision::Ask);
        assert_eq!(decide_close(CloseBehavior::StopAndExit, 0, false), CloseDecision::ExitNow);
        // (the window asks first)
        assert_eq!(decide_close(CloseBehavior::StopAndExit, 0, true), CloseDecision::StopAndExit);
        assert_eq!(decide_close(CloseBehavior::StopAndExit, 2, false), CloseDecision::StopAndExit);
    }
}
