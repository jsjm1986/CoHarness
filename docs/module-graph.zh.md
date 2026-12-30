<!-- 由 scripts/gen-module-graph.ts 生成——请勿手工编辑。
     运行 `pnpm run gen-module-graph` 重新生成。 -->

# 共享实例依赖关系图

[English](module-graph.md) | 中文

`@deepseek-ai/dsh-*` harness 包之间的 peer 依赖关系。peer 表示消费端需要提供共享实例，不包括普通运行时 dependency 或仅开发期关系。该图按 `packages/<group>/<pkg>` 层级分组；边 `a --> b` 表示包 `a` peer 依赖包 `b`。名称中的 `@deepseek-ai/dsh-` 前缀已移除。

```mermaid
flowchart TD
  subgraph group_util["packages/util"]
    pkg_atomic_write["atomic-write"]
    pkg_brand["brand"]
    pkg_chunked_list["chunked-list"]
    pkg_deque["deque"]
    pkg_home_paths["home-paths"]
    pkg_http_proxy["http-proxy"]
    pkg_launch_environment["launch-environment"]
    pkg_lazy_require["lazy-require"]
    pkg_managed_data["managed-data"]
    pkg_native_command["native-command"]
    pkg_output_retention["output-retention"]
    pkg_package_manifest["package-manifest"]
    pkg_plugin_market_index["plugin-market-index"]
    pkg_timeout["timeout"]
    pkg_util_code_language["util-code-language"]
    pkg_util_crypto["util-crypto"]
    pkg_util_text_search["util-text-search"]
    pkg_util_time["util-time"]
    pkg_util_values["util-values"]
    pkg_util_workspace_path["util-workspace-path"]
  end
  subgraph group_llm["packages/llm"]
    pkg_deepseek_llm_api_extensions["deepseek-llm-api-extensions"]
    pkg_llm["llm"]
    pkg_llm_deepseek["llm-deepseek"]
    pkg_llm_deepseek_api_key["llm-deepseek-api-key"]
    pkg_llm_pi_ai["llm-pi-ai"]
    pkg_llm_retry["llm-retry"]
    pkg_model_access["model-access"]
    pkg_model_provider_config["model-provider-config"]
    pkg_plugin_package_inventory_deepseek["plugin-package-inventory-deepseek"]
    pkg_token_meter["token-meter"]
  end
  subgraph group_core["packages/core"]
    pkg_agent["agent"]
    pkg_agent_default_model["agent-default-model"]
    pkg_agent_loop["agent-loop"]
    pkg_agent_tool_presentation["agent-tool-presentation"]
    pkg_scope["scope"]
    pkg_session["session"]
    pkg_system_prompt["system-prompt"]
    pkg_tool_executor_native["tool-executor-native"]
    pkg_tool_executor_ptc["tool-executor-ptc"]
    pkg_tools["tools"]
  end
  subgraph group_goal["packages/goal"]
    pkg_command_goal["command-goal"]
    pkg_goal["goal"]
    pkg_goal_round_driver["goal-round-driver"]
    pkg_tool_goal["tool-goal"]
  end
  subgraph group_fs["packages/fs"]
    pkg_fs["fs"]
    pkg_fs_local["fs-local"]
    pkg_fs_observation_policy["fs-observation-policy"]
    pkg_fs_patch["fs-patch"]
    pkg_fs_sandbox["fs-sandbox"]
    pkg_tool_fs["tool-fs"]
    pkg_tool_fs_search["tool-fs-search"]
    pkg_tool_str_replace_editor["tool-str-replace-editor"]
  end
  subgraph group_skill["packages/skill"]
    pkg_skill["skill"]
    pkg_skill_badge["skill-badge"]
    pkg_skill_filesystem["skill-filesystem"]
    pkg_skill_office["skill-office"]
    pkg_tool_skill["tool-skill"]
    pkg_tool_workspace_dependencies["tool-workspace-dependencies"]
  end
  subgraph group_subagent["packages/subagent"]
    pkg_subagent["subagent"]
    pkg_subagent_acp["subagent-acp"]
    pkg_subagent_claude_code["subagent-claude-code"]
    pkg_subagent_codex["subagent-codex"]
    pkg_subagent_dsh_sdk["subagent-dsh-sdk"]
    pkg_subagent_fork_in_process["subagent-fork-in-process"]
    pkg_subagent_in_process_driver["subagent-in-process-driver"]
    pkg_subagent_spawn_in_process["subagent-spawn-in-process"]
    pkg_tool_subagent["tool-subagent"]
    pkg_tool_subagent_control["tool-subagent-control"]
  end
  subgraph group_web["packages/web"]
    pkg_tool_web["tool-web"]
    pkg_web["web"]
    pkg_web_deepseek_api["web-deepseek-api"]
    pkg_web_fetch_http["web-fetch-http"]
    pkg_web_search_deepseek["web-search-deepseek"]
    pkg_web_search_exa["web-search-exa"]
    pkg_web_search_perplexity["web-search-perplexity"]
  end
  subgraph group_spill["packages/spill"]
    pkg_spill["spill"]
    pkg_spill_local["spill-local"]
    pkg_spill_policy["spill-policy"]
  end
  subgraph group_todo["packages/todo"]
    pkg_tool_todo["tool-todo"]
  end
  subgraph group_plan["packages/plan"]
    pkg_plan_mode["plan-mode"]
  end
  subgraph group_hooks["packages/hooks"]
    pkg_hook_protocol["hook-protocol"]
    pkg_hooks_claude_code["hooks-claude-code"]
    pkg_hooks_codex["hooks-codex"]
  end
  subgraph group_session_query["packages/session-query"]
    pkg_session_log_export["session-log-export"]
    pkg_session_query["session-query"]
    pkg_session_query_sqlite["session-query-sqlite"]
    pkg_tool_session_query["tool-session-query"]
  end
  subgraph group_acp["packages/acp"]
    pkg_acp["acp"]
  end
  subgraph group_api["packages/api"]
    pkg_api_gateway["api-gateway"]
    pkg_api_remote_access["api-remote-access"]
    pkg_api_remote_desktop_controller["api-remote-desktop-controller"]
    pkg_api_remotes["api-remotes"]
    pkg_api_terminal_controller["api-terminal-controller"]
  end
  subgraph group_attachment["packages/attachment"]
    pkg_attachment["attachment"]
    pkg_attachment_local["attachment-local"]
    pkg_tool_userdoc["tool-userdoc"]
    pkg_userdoc["userdoc"]
    pkg_userdoc_gateway["userdoc-gateway"]
    pkg_userdoc_local["userdoc-local"]
  end
  subgraph group_boot["packages/boot"]
    pkg_app_boot["app-boot"]
    pkg_cmdline["cmdline"]
    pkg_config_editor["config-editor"]
    pkg_hmr["hmr"]
    pkg_plugin_manager["plugin-manager"]
    pkg_plugin_market["plugin-market"]
    pkg_workspace_dependencies["workspace-dependencies"]
  end
  subgraph group_browser_use["packages/browser-use"]
    pkg_browser_profile["browser-profile"]
    pkg_browser_profile_gateway["browser-profile-gateway"]
    pkg_browser_use["browser-use"]
    pkg_tool_browser_profile["tool-browser-profile"]
  end
  subgraph group_bundle["packages/bundle"]
    pkg_acp_app["acp-app"]
    pkg_base["base"]
    pkg_headless["headless"]
    pkg_sdk_app["sdk-app"]
    pkg_sdk_minimal["sdk-minimal"]
    pkg_sdk_preset["sdk-preset"]
    pkg_web_app["web-app"]
  end
  subgraph group_client["packages/client"]
    pkg_client_connection["client-connection"]
    pkg_client_file_upload["client-file-upload"]
    pkg_client_hmr["client-hmr"]
    pkg_client_locale["client-locale"]
    pkg_client_modules["client-modules"]
    pkg_client_runtime["client-runtime"]
    pkg_client_shortcuts["client-shortcuts"]
    pkg_client_ui_agent_preset["client-ui-agent-preset"]
    pkg_client_ui_attachment["client-ui-attachment"]
    pkg_client_ui_brand_official["client-ui-brand-official"]
    pkg_client_ui_collaboration["client-ui-collaboration"]
    pkg_client_ui_commands["client-ui-commands"]
    pkg_client_ui_compaction_threshold["client-ui-compaction-threshold"]
    pkg_client_ui_conversation["client-ui-conversation"]
    pkg_client_ui_deliverables["client-ui-deliverables"]
    pkg_client_ui_directory_picker_browse["client-ui-directory-picker-browse"]
    pkg_client_ui_directory_picker_native["client-ui-directory-picker-native"]
    pkg_client_ui_dockkit["client-ui-dockkit"]
    pkg_client_ui_documents["client-ui-documents"]
    pkg_client_ui_goal["client-ui-goal"]
    pkg_client_ui_image_generation["client-ui-image-generation"]
    pkg_client_ui_input_trigger["client-ui-input-trigger"]
    pkg_client_ui_jobs["client-ui-jobs"]
    pkg_client_ui_layout["client-ui-layout"]
    pkg_client_ui_memory["client-ui-memory"]
    pkg_client_ui_model_selection["client-ui-model-selection"]
    pkg_client_ui_open_in_app["client-ui-open-in-app"]
    pkg_client_ui_permission_presets["client-ui-permission-presets"]
    pkg_client_ui_plan["client-ui-plan"]
    pkg_client_ui_plugin_manager["client-ui-plugin-manager"]
    pkg_client_ui_plugin_market["client-ui-plugin-market"]
    pkg_client_ui_primitives["client-ui-primitives"]
    pkg_client_ui_project_activity["client-ui-project-activity"]
    pkg_client_ui_reference["client-ui-reference"]
    pkg_client_ui_remote_desktop["client-ui-remote-desktop"]
    pkg_client_ui_renderer["client-ui-renderer"]
    pkg_client_ui_schedule["client-ui-schedule"]
    pkg_client_ui_settings["client-ui-settings"]
    pkg_client_ui_settings_general["client-ui-settings-general"]
    pkg_client_ui_settings_models["client-ui-settings-models"]
    pkg_client_ui_settings_plugin_inventory["client-ui-settings-plugin-inventory"]
    pkg_client_ui_settings_plugins["client-ui-settings-plugins"]
    pkg_client_ui_settings_unarchive_sessions["client-ui-settings-unarchive-sessions"]
    pkg_client_ui_shortcuts["client-ui-shortcuts"]
    pkg_client_ui_sidebar["client-ui-sidebar"]
    pkg_client_ui_sidebar_browser["client-ui-sidebar-browser"]
    pkg_client_ui_sidebar_files["client-ui-sidebar-files"]
    pkg_client_ui_sidebar_right["client-ui-sidebar-right"]
    pkg_client_ui_sidebar_terminal["client-ui-sidebar-terminal"]
    pkg_client_ui_skill["client-ui-skill"]
    pkg_client_ui_slots["client-ui-slots"]
    pkg_client_ui_subagent["client-ui-subagent"]
    pkg_client_ui_theme["client-ui-theme"]
    pkg_client_ui_thread_messaging["client-ui-thread-messaging"]
    pkg_client_ui_tool["client-ui-tool"]
    pkg_client_ui_trajectory["client-ui-trajectory"]
    pkg_client_ui_usage_alert["client-ui-usage-alert"]
    pkg_client_ui_user_questions["client-ui-user-questions"]
    pkg_client_ui_workbench["client-ui-workbench"]
    pkg_client_ui_workflow_run["client-ui-workflow-run"]
    pkg_client_ui_workspace["client-ui-workspace"]
    pkg_client_userdoc_upload["client-userdoc-upload"]
    pkg_client_web["client-web"]
  end
  subgraph group_compaction["packages/compaction"]
    pkg_command_compact["command-compact"]
    pkg_compaction["compaction"]
    pkg_compaction_basic["compaction-basic"]
    pkg_compaction_image_offload["compaction-image-offload"]
    pkg_compaction_threshold["compaction-threshold"]
    pkg_compaction_tool_result_pruner["compaction-tool-result-pruner"]
  end
  subgraph group_computer_use["packages/computer-use"]
    pkg_computer_use["computer-use"]
  end
  subgraph group_context["packages/context"]
    pkg_agent_instructions["agent-instructions"]
    pkg_archive_gateway["archive-gateway"]
    pkg_collaboration["collaboration"]
    pkg_collaboration_context["collaboration-context"]
    pkg_collaboration_gateway["collaboration-gateway"]
    pkg_execution_authority["execution-authority"]
    pkg_file_reference["file-reference"]
    pkg_file_reference_local["file-reference-local"]
    pkg_gateway_execution["gateway-execution"]
    pkg_gateway_runtime["gateway-runtime"]
    pkg_harness_dev_context["harness-dev-context"]
    pkg_resource_budget["resource-budget"]
    pkg_session_reference["session-reference"]
    pkg_time_context["time-context"]
    pkg_tmux_context["tmux-context"]
    pkg_userdoc_context["userdoc-context"]
  end
  subgraph group_credentials["packages/credentials"]
    pkg_authorization["authorization"]
    pkg_credentials["credentials"]
    pkg_credentials_local["credentials-local"]
  end
  subgraph group_deliverables["packages/deliverables"]
    pkg_tool_present["tool-present"]
    pkg_workspace_changes["workspace-changes"]
  end
  subgraph group_document["packages/document"]
    pkg_office_kit["office-kit"]
    pkg_tool_document["tool-document"]
    pkg_tool_office["tool-office"]
  end
  subgraph group_examples["packages/examples"]
    pkg_acp_demo["acp-demo"]
    pkg_agent_spine_demo["agent-spine-demo"]
    pkg_sdk_jsonrpc_demo["sdk-jsonrpc-demo"]
  end
  subgraph group_experimental["packages/experimental"]
    pkg_experimental_agent_team["experimental-agent-team"]
    pkg_experimental_agent_team_profile["experimental-agent-team-profile"]
    pkg_experimental_api_speech_to_text["experimental-api-speech-to-text"]
    pkg_experimental_auto_review["experimental-auto-review"]
    pkg_experimental_badge_skill_bundle["experimental-badge-skill-bundle"]
    pkg_experimental_browser_use_chrome_devtools_mcp["experimental-browser-use-chrome-devtools-mcp"]
    pkg_experimental_browser_use_playwright_mcp["experimental-browser-use-playwright-mcp"]
    pkg_experimental_browser_use_runtime["experimental-browser-use-runtime"]
    pkg_experimental_browser_use_stagehand_native["experimental-browser-use-stagehand-native"]
    pkg_experimental_claude_code_mods["experimental-claude-code-mods"]
    pkg_experimental_client_ui_agent_team["experimental-client-ui-agent-team"]
    pkg_experimental_client_ui_claude_code_mods["experimental-client-ui-claude-code-mods"]
    pkg_experimental_client_ui_cot_translation["experimental-client-ui-cot-translation"]
    pkg_experimental_client_ui_forge["experimental-client-ui-forge"]
    pkg_experimental_client_ui_read_aloud["experimental-client-ui-read-aloud"]
    pkg_experimental_client_ui_sidechat["experimental-client-ui-sidechat"]
    pkg_experimental_client_ui_slot_inspector["experimental-client-ui-slot-inspector"]
    pkg_experimental_client_ui_voice_input["experimental-client-ui-voice-input"]
    pkg_experimental_computer_use_cua_driver_mcp["experimental-computer-use-cua-driver-mcp"]
    pkg_experimental_computer_use_cua_driver_native["experimental-computer-use-cua-driver-native"]
    pkg_experimental_cot_translation_bundle["experimental-cot-translation-bundle"]
    pkg_experimental_cua_window["experimental-cua-window"]
    pkg_experimental_forge["experimental-forge"]
    pkg_experimental_forge_github["experimental-forge-github"]
    pkg_experimental_forge_gitlab["experimental-forge-gitlab"]
    pkg_experimental_forge_session["experimental-forge-session"]
    pkg_experimental_inspector["experimental-inspector"]
    pkg_experimental_inspector_profile["experimental-inspector-profile"]
    pkg_experimental_plugin_market_bundle["experimental-plugin-market-bundle"]
    pkg_experimental_ptc_runtime_python["experimental-ptc-runtime-python"]
    pkg_experimental_ralph_bundle["experimental-ralph-bundle"]
    pkg_experimental_read_aloud["experimental-read-aloud"]
    pkg_experimental_read_aloud_bundle["experimental-read-aloud-bundle"]
    pkg_experimental_schedule_bundle["experimental-schedule-bundle"]
    pkg_experimental_session_auto_resume["experimental-session-auto-resume"]
    pkg_experimental_session_inspector["experimental-session-inspector"]
    pkg_experimental_session_search["experimental-session-search"]
    pkg_experimental_session_titles_bundle["experimental-session-titles-bundle"]
    pkg_experimental_speech_to_text["experimental-speech-to-text"]
    pkg_experimental_speech_to_text_deepseek["experimental-speech-to-text-deepseek"]
    pkg_experimental_speech_to_text_sensevoice["experimental-speech-to-text-sensevoice"]
    pkg_experimental_subagent_oar["experimental-subagent-oar"]
    pkg_experimental_terminal_bundle["experimental-terminal-bundle"]
    pkg_experimental_text_to_speech["experimental-text-to-speech"]
    pkg_experimental_text_to_speech_deepseek["experimental-text-to-speech-deepseek"]
    pkg_experimental_timeline["experimental-timeline"]
    pkg_experimental_tool_agent_team["experimental-tool-agent-team"]
    pkg_experimental_tool_subagent_oar["experimental-tool-subagent-oar"]
    pkg_experimental_tool_verify_host["experimental-tool-verify-host"]
    pkg_experimental_tool_worktree["experimental-tool-worktree"]
    pkg_experimental_translator["experimental-translator"]
    pkg_experimental_voice_authorization["experimental-voice-authorization"]
    pkg_experimental_voice_input_bundle["experimental-voice-input-bundle"]
    pkg_experimental_worktree["experimental-worktree"]
  end
  subgraph group_extensions["packages/extensions"]
    pkg_client_ui_cordis["client-ui-cordis"]
    pkg_cordis_client_runner["cordis-client-runner"]
    pkg_cordis_host_runner["cordis-host-runner"]
    pkg_tool_cordis["tool-cordis"]
  end
  subgraph group_guard["packages/guard"]
    pkg_repeat_tool_reminder["repeat-tool-reminder"]
    pkg_tool_call_timeout_policy["tool-call-timeout-policy"]
  end
  subgraph group_host["packages/host"]
    pkg_host_apiproxy["host-apiproxy"]
    pkg_host_directory_picker["host-directory-picker"]
    pkg_host_directory_picker_auto["host-directory-picker-auto"]
    pkg_host_directory_picker_browse["host-directory-picker-browse"]
    pkg_host_directory_picker_native["host-directory-picker-native"]
    pkg_host_frontend_static["host-frontend-static"]
    pkg_host_open_in_app["host-open-in-app"]
    pkg_host_plugin_inventory["host-plugin-inventory"]
    pkg_host_userdoc_http["host-userdoc-http"]
    pkg_host_webserver["host-webserver"]
  end
  subgraph group_identity["packages/identity"]
    pkg_anonymous_user_id["anonymous-user-id"]
  end
  subgraph group_image["packages/image"]
    pkg_image_generation["image-generation"]
    pkg_tool_image_generation["tool-image-generation"]
  end
  subgraph group_interaction["packages/interaction"]
    pkg_commands["commands"]
    pkg_permission_presets["permission-presets"]
    pkg_project_questions_gateway["project-questions-gateway"]
    pkg_tool_ask_user["tool-ask-user"]
    pkg_user_approval["user-approval"]
    pkg_user_questions["user-questions"]
  end
  subgraph group_jobs["packages/jobs"]
    pkg_jobs["jobs"]
    pkg_jobs_local["jobs-local"]
    pkg_tool_jobs["tool-jobs"]
  end
  subgraph group_lsp["packages/lsp"]
    pkg_lsp["lsp"]
    pkg_lsp_stdio["lsp-stdio"]
    pkg_tool_lsp["tool-lsp"]
  end
  subgraph group_mcp["packages/mcp"]
    pkg_mcp_client["mcp-client"]
    pkg_mcp_manager["mcp-manager"]
    pkg_mcp_resources["mcp-resources"]
  end
  subgraph group_memory["packages/memory"]
    pkg_memory["memory"]
    pkg_memory_context["memory-context"]
    pkg_memory_curation["memory-curation"]
    pkg_tool_memory["tool-memory"]
  end
  subgraph group_preset["packages/preset"]
    pkg_agent_preset["agent-preset"]
    pkg_agent_preset_registry["agent-preset-registry"]
    pkg_persona["persona"]
  end
  subgraph group_ptc_runtime["packages/ptc-runtime"]
    pkg_ptc_runtime["ptc-runtime"]
    pkg_ptc_runtime_node["ptc-runtime-node"]
  end
  subgraph group_remote_desktop["packages/remote-desktop"]
    pkg_remote_desktop["remote-desktop"]
    pkg_remote_desktop_stream["remote-desktop-stream"]
    pkg_remote_desktop_vnc["remote-desktop-vnc"]
  end
  subgraph group_sandbox["packages/sandbox"]
    pkg_sandbox["sandbox"]
    pkg_sandbox_local["sandbox-local"]
    pkg_sandbox_policy["sandbox-policy"]
    pkg_sandbox_windows_acl["sandbox-windows-acl"]
  end
  subgraph group_schedule["packages/schedule"]
    pkg_schedule["schedule"]
    pkg_tool_schedule["tool-schedule"]
  end
  subgraph group_sdk["packages/sdk"]
    pkg_sdk_client["sdk-client"]
    pkg_sdk_jsonrpc_server["sdk-jsonrpc-server"]
    pkg_sdk_protocol["sdk-protocol"]
  end
  subgraph group_session["packages/session"]
    pkg_session_checkpoint_policy["session-checkpoint-policy"]
    pkg_session_format["session-format"]
    pkg_session_format_catalog["session-format-catalog"]
    pkg_session_format_v0_to_v1["session-format-v0-to-v1"]
    pkg_session_format_v1_to_v2["session-format-v1-to-v2"]
    pkg_session_format_v2_to_v3["session-format-v2-to-v3"]
    pkg_session_format_v3_to_v4["session-format-v3-to-v4"]
    pkg_session_format_v4_to_v5["session-format-v4-to-v5"]
    pkg_session_format_v5_to_v6["session-format-v5-to-v6"]
    pkg_session_format_v6_to_v7["session-format-v6-to-v7"]
    pkg_session_log_deepseek["session-log-deepseek"]
    pkg_session_persistence["session-persistence"]
    pkg_session_persistence_gateway["session-persistence-gateway"]
    pkg_session_persistence_jsonl["session-persistence-jsonl"]
    pkg_session_persistence_sqlite["session-persistence-sqlite"]
    pkg_session_projection["session-projection"]
    pkg_session_projection_cache["session-projection-cache"]
    pkg_session_stats["session-stats"]
    pkg_session_telemetry["session-telemetry"]
    pkg_session_telemetry_otel["session-telemetry-otel"]
    pkg_session_title["session-title"]
    pkg_session_title_all_prompts_llm["session-title-all-prompts-llm"]
    pkg_session_title_first_prompt_llm["session-title-first-prompt-llm"]
    pkg_session_title_llm["session-title-llm"]
    pkg_session_turn_outline["session-turn-outline"]
    pkg_thread_messaging["thread-messaging"]
    pkg_tool_working_directory["tool-working-directory"]
    pkg_working_directory["working-directory"]
  end
  subgraph group_settings["packages/settings"]
    pkg_settings["settings"]
    pkg_settings_file["settings-file"]
  end
  subgraph group_shell["packages/shell"]
    pkg_bash_local["bash-local"]
    pkg_bash_sandbox["bash-sandbox"]
    pkg_pwsh_local["pwsh-local"]
    pkg_pwsh_sandbox["pwsh-sandbox"]
    pkg_shell["shell"]
    pkg_shell_env["shell-env"]
    pkg_tool_bash["tool-bash"]
    pkg_tool_bash_persistent["tool-bash-persistent"]
    pkg_tool_pwsh["tool-pwsh"]
    pkg_tool_pwsh_persistent["tool-pwsh-persistent"]
  end
  subgraph group_ssh["packages/ssh"]
    pkg_fs_ssh["fs-ssh"]
    pkg_sandbox_ssh["sandbox-ssh"]
    pkg_ssh["ssh"]
    pkg_ssh_helper_runtime["ssh-helper-runtime"]
    pkg_subprocess_ssh["subprocess-ssh"]
  end
  subgraph group_storage["packages/storage"]
    pkg_storage["storage"]
    pkg_storage_domain["storage-domain"]
    pkg_storage_json["storage-json"]
    pkg_storage_sqlite["storage-sqlite"]
  end
  subgraph group_subprocess["packages/subprocess"]
    pkg_subprocess["subprocess"]
    pkg_subprocess_local["subprocess-local"]
    pkg_win32_process["win32-process"]
  end
  subgraph group_terminal["packages/terminal"]
    pkg_terminal["terminal"]
    pkg_terminal_bash["terminal-bash"]
    pkg_tool_terminal["tool-terminal"]
  end
  subgraph group_test_support["packages/test-support"]
    pkg_agent_loop_testkit["agent-loop-testkit"]
    pkg_client_test_runtime["client-test-runtime"]
    pkg_llm_mock_server["llm-mock-server"]
    pkg_llm_replay["llm-replay"]
    pkg_loader_smoke["loader-smoke"]
    pkg_remote_mock["remote-mock"]
    pkg_session_snapshot["session-snapshot"]
    pkg_tool_testkit["tool-testkit"]
  end
  subgraph group_typert["packages/typert"]
    pkg_typert_generator["typert-generator"]
    pkg_typert_loader["typert-loader"]
    pkg_typert_protocol["typert-protocol"]
    pkg_typert_registry["typert-registry"]
  end
  subgraph group_webhook["packages/webhook"]
    pkg_webhook["webhook"]
    pkg_webhook_github["webhook-github"]
  end
  subgraph group_workflow["packages/workflow"]
    pkg_tool_ralph["tool-ralph"]
    pkg_tool_workflow["tool-workflow"]
    pkg_workflow["workflow"]
    pkg_workflow_ptc["workflow-ptc"]
  end
  subgraph group_workspace["packages/workspace"]
    pkg_workspace["workspace"]
  end
  pkg_attachment --> pkg_brand
  pkg_userdoc --> pkg_brand
  pkg_browser_use --> pkg_brand
  pkg_client_modules --> pkg_host_webserver
  pkg_client_modules --> pkg_package_manifest
  pkg_resource_budget --> pkg_brand
  pkg_credentials --> pkg_brand
  pkg_anonymous_user_id --> pkg_brand
  pkg_anonymous_user_id --> pkg_home_paths
  pkg_anonymous_user_id --> pkg_managed_data
  pkg_storage_domain --> pkg_storage
  pkg_storage_json --> pkg_managed_data
  pkg_storage_json --> pkg_storage
  pkg_storage_sqlite --> pkg_managed_data
  pkg_storage_sqlite --> pkg_storage
  pkg_remote_mock --> pkg_typert_protocol
  pkg_typert_registry --> pkg_typert_protocol
  pkg_llm --> pkg_model_access
  pkg_llm --> pkg_resource_budget
  pkg_attachment_local --> pkg_attachment
  pkg_attachment_local --> pkg_home_paths
  pkg_attachment_local --> pkg_managed_data
  pkg_userdoc_local --> pkg_home_paths
  pkg_userdoc_local --> pkg_managed_data
  pkg_userdoc_local --> pkg_userdoc
  pkg_client_hmr --> pkg_client_modules
  pkg_client_hmr --> pkg_host_webserver
  pkg_client_userdoc_upload --> pkg_userdoc
  pkg_credentials_local --> pkg_atomic_write
  pkg_credentials_local --> pkg_credentials
  pkg_credentials_local --> pkg_home_paths
  pkg_credentials_local --> pkg_launch_environment
  pkg_credentials_local --> pkg_managed_data
  pkg_subprocess --> pkg_brand
  pkg_subprocess --> pkg_http_proxy
  pkg_subprocess --> pkg_resource_budget
  pkg_typert_loader --> pkg_typert_registry
  pkg_session --> pkg_brand
  pkg_session --> pkg_llm
  pkg_session --> pkg_scope
  pkg_session --> pkg_session_format
  pkg_session --> pkg_typert_protocol
  pkg_system_prompt --> pkg_llm
  pkg_system_prompt --> pkg_scope
  pkg_skill --> pkg_llm
  pkg_skill --> pkg_scope
  pkg_authorization --> pkg_credentials
  pkg_authorization --> pkg_llm
  pkg_experimental_forge_github --> pkg_experimental_forge
  pkg_experimental_forge_github --> pkg_subprocess
  pkg_experimental_forge_gitlab --> pkg_experimental_forge
  pkg_experimental_forge_gitlab --> pkg_subprocess
  pkg_lsp --> pkg_brand
  pkg_lsp --> pkg_llm
  pkg_sandbox_windows_acl --> pkg_subprocess
  pkg_subprocess_local --> pkg_resource_budget
  pkg_subprocess_local --> pkg_subprocess
  pkg_subprocess_local --> pkg_timeout
  pkg_skill_badge --> pkg_skill
  pkg_skill_office --> pkg_skill
  pkg_spill --> pkg_brand
  pkg_spill --> pkg_llm
  pkg_spill --> pkg_session
  pkg_app_boot --> pkg_home_paths
  pkg_app_boot --> pkg_launch_environment
  pkg_app_boot --> pkg_managed_data
  pkg_app_boot --> pkg_system_prompt
  pkg_browser_profile --> pkg_brand
  pkg_browser_profile --> pkg_session
  pkg_collaboration --> pkg_session
  pkg_collaboration --> pkg_typert_protocol
  pkg_persona --> pkg_system_prompt
  pkg_remote_desktop --> pkg_brand
  pkg_remote_desktop --> pkg_session
  pkg_sandbox --> pkg_llm
  pkg_sandbox --> pkg_session
  pkg_sandbox --> pkg_util_values
  pkg_session_format_catalog --> pkg_session
  pkg_session_log_deepseek --> pkg_deepseek_llm_api_extensions
  pkg_session_log_deepseek --> pkg_launch_environment
  pkg_session_log_deepseek --> pkg_session
  pkg_session_projection --> pkg_session
  pkg_settings --> pkg_brand
  pkg_settings --> pkg_package_manifest
  pkg_settings --> pkg_session
  pkg_session_snapshot --> pkg_http_proxy
  pkg_session_snapshot --> pkg_session
  pkg_agent --> pkg_llm
  pkg_agent --> pkg_scope
  pkg_agent --> pkg_session
  pkg_agent --> pkg_session_projection
  pkg_agent --> pkg_system_prompt
  pkg_agent --> pkg_typert_protocol
  pkg_agent --> pkg_util_values
  pkg_fs --> pkg_brand
  pkg_fs --> pkg_llm
  pkg_fs --> pkg_sandbox
  pkg_spill_local --> pkg_spill
  pkg_hmr --> pkg_app_boot
  pkg_hmr --> pkg_cmdline
  pkg_experimental_speech_to_text --> pkg_settings
  pkg_experimental_text_to_speech --> pkg_settings
  pkg_experimental_voice_authorization --> pkg_collaboration
  pkg_experimental_voice_authorization --> pkg_credentials
  pkg_experimental_voice_authorization --> pkg_session
  pkg_ptc_runtime --> pkg_attachment
  pkg_ptc_runtime --> pkg_llm
  pkg_ptc_runtime --> pkg_sandbox
  pkg_remote_desktop_stream --> pkg_host_webserver
  pkg_remote_desktop_stream --> pkg_remote_desktop
  pkg_remote_desktop_vnc --> pkg_atomic_write
  pkg_remote_desktop_vnc --> pkg_credentials
  pkg_remote_desktop_vnc --> pkg_remote_desktop
  pkg_remote_desktop_vnc --> pkg_session
  pkg_remote_desktop_vnc --> pkg_util_values
  pkg_sandbox_local --> pkg_llm
  pkg_sandbox_local --> pkg_sandbox
  pkg_sandbox_local --> pkg_session
  pkg_session_persistence --> pkg_brand
  pkg_session_persistence --> pkg_session
  pkg_session_persistence --> pkg_session_format
  pkg_session_persistence --> pkg_session_format_catalog
  pkg_session_persistence --> pkg_timeout
  pkg_session_persistence --> pkg_util_values
  pkg_session_stats --> pkg_llm
  pkg_session_stats --> pkg_session
  pkg_session_stats --> pkg_session_projection
  pkg_session_title --> pkg_brand
  pkg_session_title --> pkg_llm
  pkg_session_title --> pkg_session
  pkg_session_title --> pkg_session_projection
  pkg_session_turn_outline --> pkg_llm
  pkg_session_turn_outline --> pkg_session
  pkg_session_turn_outline --> pkg_session_projection
  pkg_settings_file --> pkg_atomic_write
  pkg_settings_file --> pkg_home_paths
  pkg_settings_file --> pkg_managed_data
  pkg_settings_file --> pkg_settings
  pkg_shell --> pkg_sandbox
  pkg_shell --> pkg_settings
  pkg_shell --> pkg_subprocess
  pkg_llm_retry --> pkg_agent
  pkg_llm_retry --> pkg_brand
  pkg_llm_retry --> pkg_llm
  pkg_llm_retry --> pkg_session
  pkg_llm_retry --> pkg_session_projection
  pkg_llm_retry --> pkg_timeout
  pkg_agent_default_model --> pkg_agent
  pkg_agent_default_model --> pkg_llm
  pkg_agent_default_model --> pkg_settings
  pkg_goal --> pkg_agent
  pkg_goal --> pkg_brand
  pkg_goal --> pkg_llm
  pkg_goal --> pkg_scope
  pkg_goal --> pkg_session
  pkg_goal --> pkg_session_projection
  pkg_goal --> pkg_typert_protocol
  pkg_fs_local --> pkg_fs
  pkg_fs_observation_policy --> pkg_fs
  pkg_skill_filesystem --> pkg_fs
  pkg_skill_filesystem --> pkg_home_paths
  pkg_skill_filesystem --> pkg_skill
  pkg_web --> pkg_agent
  pkg_web --> pkg_llm
  pkg_web --> pkg_model_access
  pkg_web --> pkg_resource_budget
  pkg_web --> pkg_session
  pkg_web --> pkg_settings
  pkg_config_editor --> pkg_app_boot
  pkg_config_editor --> pkg_hmr
  pkg_collaboration_context --> pkg_agent
  pkg_collaboration_context --> pkg_collaboration
  pkg_collaboration_context --> pkg_llm
  pkg_collaboration_context --> pkg_session
  pkg_file_reference --> pkg_agent
  pkg_file_reference --> pkg_typert_protocol
  pkg_harness_dev_context --> pkg_agent
  pkg_harness_dev_context --> pkg_session
  pkg_harness_dev_context --> pkg_session_projection
  pkg_harness_dev_context --> pkg_system_prompt
  pkg_time_context --> pkg_agent
  pkg_time_context --> pkg_llm
  pkg_time_context --> pkg_session
  pkg_time_context --> pkg_session_projection
  pkg_tmux_context --> pkg_agent
  pkg_tmux_context --> pkg_llm
  pkg_tmux_context --> pkg_session
  pkg_tmux_context --> pkg_session_projection
  pkg_tmux_context --> pkg_shell
  pkg_userdoc_context --> pkg_agent
  pkg_userdoc_context --> pkg_llm
  pkg_userdoc_context --> pkg_session
  pkg_userdoc_context --> pkg_userdoc
  pkg_experimental_api_speech_to_text --> pkg_credentials
  pkg_experimental_api_speech_to_text --> pkg_experimental_speech_to_text
  pkg_experimental_api_speech_to_text --> pkg_session
  pkg_experimental_api_speech_to_text --> pkg_typert_protocol
  pkg_experimental_read_aloud --> pkg_credentials
  pkg_experimental_read_aloud --> pkg_experimental_text_to_speech
  pkg_experimental_read_aloud --> pkg_llm
  pkg_experimental_read_aloud --> pkg_session
  pkg_experimental_read_aloud --> pkg_session_persistence
  pkg_experimental_read_aloud --> pkg_typert_protocol
  pkg_experimental_speech_to_text_deepseek --> pkg_credentials
  pkg_experimental_speech_to_text_deepseek --> pkg_experimental_speech_to_text
  pkg_experimental_speech_to_text_sensevoice --> pkg_experimental_speech_to_text
  pkg_experimental_speech_to_text_sensevoice --> pkg_subprocess
  pkg_experimental_text_to_speech_deepseek --> pkg_credentials
  pkg_experimental_text_to_speech_deepseek --> pkg_experimental_text_to_speech
  pkg_experimental_translator --> pkg_credentials
  pkg_experimental_translator --> pkg_launch_environment
  pkg_experimental_translator --> pkg_llm
  pkg_experimental_translator --> pkg_session
  pkg_experimental_translator --> pkg_session_persistence
  pkg_experimental_translator --> pkg_settings
  pkg_experimental_translator --> pkg_timeout
  pkg_experimental_translator --> pkg_util_values
  pkg_commands --> pkg_agent
  pkg_commands --> pkg_attachment
  pkg_commands --> pkg_brand
  pkg_commands --> pkg_llm
  pkg_commands --> pkg_scope
  pkg_commands --> pkg_session
  pkg_commands --> pkg_typert_protocol
  pkg_user_approval --> pkg_agent
  pkg_user_approval --> pkg_brand
  pkg_user_approval --> pkg_llm
  pkg_user_approval --> pkg_scope
  pkg_user_approval --> pkg_session
  pkg_user_approval --> pkg_session_projection
  pkg_user_approval --> pkg_system_prompt
  pkg_lsp_stdio --> pkg_brand
  pkg_lsp_stdio --> pkg_fs
  pkg_lsp_stdio --> pkg_llm
  pkg_lsp_stdio --> pkg_lsp
  pkg_lsp_stdio --> pkg_subprocess
  pkg_lsp_stdio --> pkg_timeout
  pkg_agent_preset_registry --> pkg_agent
  pkg_agent_preset_registry --> pkg_atomic_write
  pkg_agent_preset_registry --> pkg_collaboration
  pkg_agent_preset_registry --> pkg_home_paths
  pkg_agent_preset_registry --> pkg_managed_data
  pkg_agent_preset_registry --> pkg_scope
  pkg_agent_preset_registry --> pkg_session
  pkg_agent_preset_registry --> pkg_session_projection
  pkg_agent_preset_registry --> pkg_settings
  pkg_agent_preset_registry --> pkg_system_prompt
  pkg_agent_preset_registry --> pkg_typert_protocol
  pkg_sandbox_policy --> pkg_agent
  pkg_sandbox_policy --> pkg_sandbox
  pkg_sandbox_policy --> pkg_session
  pkg_sandbox_policy --> pkg_session_projection
  pkg_sandbox_policy --> pkg_system_prompt
  pkg_session_persistence_jsonl --> pkg_managed_data
  pkg_session_persistence_jsonl --> pkg_session
  pkg_session_persistence_jsonl --> pkg_session_persistence
  pkg_session_persistence_sqlite --> pkg_llm
  pkg_session_persistence_sqlite --> pkg_session
  pkg_session_persistence_sqlite --> pkg_session_persistence
  pkg_session_projection_cache --> pkg_agent
  pkg_session_projection_cache --> pkg_session
  pkg_session_projection_cache --> pkg_session_projection
  pkg_session_projection_cache --> pkg_storage_domain
  pkg_session_telemetry --> pkg_agent
  pkg_session_telemetry --> pkg_session
  pkg_session_title_llm --> pkg_llm
  pkg_session_title_llm --> pkg_session
  pkg_session_title_llm --> pkg_session_title
  pkg_session_title_llm --> pkg_timeout
  pkg_bash_local --> pkg_settings
  pkg_bash_local --> pkg_shell
  pkg_bash_local --> pkg_subprocess
  pkg_bash_local --> pkg_timeout
  pkg_pwsh_local --> pkg_settings
  pkg_pwsh_local --> pkg_shell
  pkg_pwsh_local --> pkg_subprocess
  pkg_pwsh_local --> pkg_timeout
  pkg_terminal --> pkg_agent
  pkg_terminal --> pkg_brand
  pkg_loader_smoke --> pkg_agent
  pkg_loader_smoke --> pkg_http_proxy
  pkg_loader_smoke --> pkg_llm
  pkg_loader_smoke --> pkg_session
  pkg_workflow --> pkg_agent
  pkg_workflow --> pkg_brand
  pkg_workflow --> pkg_llm
  pkg_workflow --> pkg_session
  pkg_workspace --> pkg_brand
  pkg_workspace --> pkg_fs
  pkg_workspace --> pkg_session
  pkg_workspace --> pkg_session_persistence
  pkg_workspace --> pkg_storage
  pkg_workspace --> pkg_storage_domain
  pkg_plugin_package_inventory_deepseek --> pkg_agent
  pkg_plugin_package_inventory_deepseek --> pkg_agent_preset_registry
  pkg_plugin_package_inventory_deepseek --> pkg_deepseek_llm_api_extensions
  pkg_plugin_package_inventory_deepseek --> pkg_session
  pkg_tools --> pkg_agent
  pkg_tools --> pkg_llm
  pkg_tools --> pkg_scope
  pkg_tools --> pkg_session
  pkg_tools --> pkg_system_prompt
  pkg_tools --> pkg_user_approval
  pkg_fs_sandbox --> pkg_fs
  pkg_fs_sandbox --> pkg_fs_local
  pkg_fs_sandbox --> pkg_sandbox
  pkg_fs_sandbox --> pkg_sandbox_policy
  pkg_web_fetch_http --> pkg_http_proxy
  pkg_web_fetch_http --> pkg_timeout
  pkg_web_fetch_http --> pkg_web
  pkg_web_search_deepseek --> pkg_agent
  pkg_web_search_deepseek --> pkg_credentials
  pkg_web_search_deepseek --> pkg_launch_environment
  pkg_web_search_deepseek --> pkg_llm
  pkg_web_search_deepseek --> pkg_model_access
  pkg_web_search_deepseek --> pkg_resource_budget
  pkg_web_search_deepseek --> pkg_session
  pkg_web_search_deepseek --> pkg_settings
  pkg_web_search_deepseek --> pkg_web
  pkg_web_search_exa --> pkg_launch_environment
  pkg_web_search_exa --> pkg_web
  pkg_web_search_perplexity --> pkg_credentials
  pkg_web_search_perplexity --> pkg_launch_environment
  pkg_web_search_perplexity --> pkg_llm
  pkg_web_search_perplexity --> pkg_session
  pkg_web_search_perplexity --> pkg_web
  pkg_hook_protocol --> pkg_sandbox_policy
  pkg_hook_protocol --> pkg_session
  pkg_hook_protocol --> pkg_shell
  pkg_session_query --> pkg_brand
  pkg_session_query --> pkg_llm
  pkg_session_query --> pkg_session
  pkg_session_query --> pkg_session_persistence
  pkg_session_query --> pkg_session_projection
  pkg_session_query --> pkg_session_projection_cache
  pkg_session_query --> pkg_session_title
  pkg_compaction --> pkg_brand
  pkg_compaction --> pkg_commands
  pkg_compaction --> pkg_llm
  pkg_compaction --> pkg_session
  pkg_experimental_ptc_runtime_python --> pkg_ptc_runtime
  pkg_experimental_ptc_runtime_python --> pkg_sandbox
  pkg_experimental_ptc_runtime_python --> pkg_sandbox_policy
  pkg_experimental_ptc_runtime_python --> pkg_subprocess
  pkg_experimental_ptc_runtime_python --> pkg_subprocess_local
  pkg_experimental_ptc_runtime_python --> pkg_timeout
  pkg_experimental_ptc_runtime_python --> pkg_util_values
  pkg_host_plugin_inventory --> pkg_agent_preset_registry
  pkg_host_plugin_inventory --> pkg_brand
  pkg_host_plugin_inventory --> pkg_typert_protocol
  pkg_agent_preset --> pkg_agent_preset_registry
  pkg_ptc_runtime_node --> pkg_fs
  pkg_ptc_runtime_node --> pkg_ptc_runtime
  pkg_ptc_runtime_node --> pkg_sandbox
  pkg_ptc_runtime_node --> pkg_sandbox_policy
  pkg_ptc_runtime_node --> pkg_session
  pkg_ptc_runtime_node --> pkg_subprocess
  pkg_ptc_runtime_node --> pkg_timeout
  pkg_session_telemetry_otel --> pkg_anonymous_user_id
  pkg_session_telemetry_otel --> pkg_llm
  pkg_session_telemetry_otel --> pkg_session
  pkg_session_telemetry_otel --> pkg_session_telemetry
  pkg_session_title_all_prompts_llm --> pkg_llm
  pkg_session_title_all_prompts_llm --> pkg_session
  pkg_session_title_all_prompts_llm --> pkg_session_title
  pkg_session_title_all_prompts_llm --> pkg_session_title_llm
  pkg_session_title_first_prompt_llm --> pkg_llm
  pkg_session_title_first_prompt_llm --> pkg_session
  pkg_session_title_first_prompt_llm --> pkg_session_title
  pkg_session_title_first_prompt_llm --> pkg_session_title_llm
  pkg_working_directory --> pkg_agent
  pkg_working_directory --> pkg_agent_preset_registry
  pkg_working_directory --> pkg_fs
  pkg_working_directory --> pkg_llm
  pkg_working_directory --> pkg_session
  pkg_working_directory --> pkg_session_projection
  pkg_working_directory --> pkg_system_prompt
  pkg_bash_sandbox --> pkg_bash_local
  pkg_bash_sandbox --> pkg_sandbox
  pkg_bash_sandbox --> pkg_sandbox_policy
  pkg_bash_sandbox --> pkg_shell
  pkg_pwsh_sandbox --> pkg_pwsh_local
  pkg_pwsh_sandbox --> pkg_sandbox
  pkg_pwsh_sandbox --> pkg_sandbox_policy
  pkg_pwsh_sandbox --> pkg_shell
  pkg_llm_deepseek --> pkg_anonymous_user_id
  pkg_llm_deepseek --> pkg_atomic_write
  pkg_llm_deepseek --> pkg_attachment
  pkg_llm_deepseek --> pkg_deepseek_llm_api_extensions
  pkg_llm_deepseek --> pkg_fs
  pkg_llm_deepseek --> pkg_home_paths
  pkg_llm_deepseek --> pkg_launch_environment
  pkg_llm_deepseek --> pkg_llm
  pkg_llm_deepseek --> pkg_timeout
  pkg_llm_deepseek --> pkg_web_search_deepseek
  pkg_token_meter --> pkg_compaction
  pkg_token_meter --> pkg_llm
  pkg_token_meter --> pkg_llm_retry
  pkg_token_meter --> pkg_session
  pkg_token_meter --> pkg_session_projection
  pkg_agent_loop --> pkg_agent
  pkg_agent_loop --> pkg_llm
  pkg_agent_loop --> pkg_scope
  pkg_agent_loop --> pkg_session
  pkg_agent_loop --> pkg_session_persistence
  pkg_agent_loop --> pkg_session_projection
  pkg_agent_loop --> pkg_settings
  pkg_agent_loop --> pkg_system_prompt
  pkg_agent_loop --> pkg_tools
  pkg_agent_tool_presentation --> pkg_tools
  pkg_tool_executor_native --> pkg_tools
  pkg_tool_executor_ptc --> pkg_agent
  pkg_tool_executor_ptc --> pkg_llm
  pkg_tool_executor_ptc --> pkg_ptc_runtime
  pkg_tool_executor_ptc --> pkg_sandbox
  pkg_tool_executor_ptc --> pkg_sandbox_policy
  pkg_tool_executor_ptc --> pkg_scope
  pkg_tool_executor_ptc --> pkg_session
  pkg_tool_executor_ptc --> pkg_tools
  pkg_tool_executor_ptc --> pkg_user_approval
  pkg_tool_executor_ptc --> pkg_working_directory
  pkg_tool_goal --> pkg_agent
  pkg_tool_goal --> pkg_goal
  pkg_tool_goal --> pkg_llm
  pkg_tool_goal --> pkg_session
  pkg_tool_goal --> pkg_session_projection
  pkg_tool_goal --> pkg_system_prompt
  pkg_tool_goal --> pkg_tools
  pkg_tool_fs --> pkg_attachment
  pkg_tool_fs --> pkg_fs
  pkg_tool_fs --> pkg_llm
  pkg_tool_fs --> pkg_sandbox
  pkg_tool_fs --> pkg_sandbox_policy
  pkg_tool_fs --> pkg_session
  pkg_tool_fs --> pkg_system_prompt
  pkg_tool_fs --> pkg_tools
  pkg_tool_fs --> pkg_user_approval
  pkg_tool_fs_search --> pkg_fs
  pkg_tool_fs_search --> pkg_llm
  pkg_tool_fs_search --> pkg_output_retention
  pkg_tool_fs_search --> pkg_session
  pkg_tool_fs_search --> pkg_spill
  pkg_tool_fs_search --> pkg_subprocess
  pkg_tool_fs_search --> pkg_system_prompt
  pkg_tool_fs_search --> pkg_timeout
  pkg_tool_fs_search --> pkg_tools
  pkg_tool_fs_search --> pkg_util_values
  pkg_tool_str_replace_editor --> pkg_fs
  pkg_tool_str_replace_editor --> pkg_output_retention
  pkg_tool_str_replace_editor --> pkg_sandbox
  pkg_tool_str_replace_editor --> pkg_sandbox_policy
  pkg_tool_str_replace_editor --> pkg_tools
  pkg_tool_skill --> pkg_agent
  pkg_tool_skill --> pkg_llm
  pkg_tool_skill --> pkg_session
  pkg_tool_skill --> pkg_skill
  pkg_tool_skill --> pkg_tools
  pkg_tool_skill --> pkg_working_directory
  pkg_tool_workspace_dependencies --> pkg_tools
  pkg_tool_web --> pkg_llm
  pkg_tool_web --> pkg_system_prompt
  pkg_tool_web --> pkg_tools
  pkg_tool_web --> pkg_util_values
  pkg_tool_web --> pkg_web
  pkg_web_deepseek_api --> pkg_agent
  pkg_web_deepseek_api --> pkg_credentials
  pkg_web_deepseek_api --> pkg_launch_environment
  pkg_web_deepseek_api --> pkg_session
  pkg_web_deepseek_api --> pkg_settings
  pkg_web_deepseek_api --> pkg_web
  pkg_web_deepseek_api --> pkg_web_fetch_http
  pkg_tool_todo --> pkg_agent
  pkg_tool_todo --> pkg_llm
  pkg_tool_todo --> pkg_session
  pkg_tool_todo --> pkg_session_projection
  pkg_tool_todo --> pkg_tools
  pkg_hooks_codex --> pkg_agent
  pkg_hooks_codex --> pkg_app_boot
  pkg_hooks_codex --> pkg_hook_protocol
  pkg_hooks_codex --> pkg_llm
  pkg_hooks_codex --> pkg_session
  pkg_hooks_codex --> pkg_session_persistence
  pkg_hooks_codex --> pkg_session_projection
  pkg_hooks_codex --> pkg_tools
  pkg_hooks_codex --> pkg_working_directory
  pkg_session_query_sqlite --> pkg_session
  pkg_session_query_sqlite --> pkg_session_persistence
  pkg_session_query_sqlite --> pkg_session_query
  pkg_tool_session_query --> pkg_agent
  pkg_tool_session_query --> pkg_collaboration
  pkg_tool_session_query --> pkg_compaction
  pkg_tool_session_query --> pkg_llm
  pkg_tool_session_query --> pkg_session
  pkg_tool_session_query --> pkg_session_projection
  pkg_tool_session_query --> pkg_session_query
  pkg_tool_session_query --> pkg_system_prompt
  pkg_tool_session_query --> pkg_timeout
  pkg_tool_session_query --> pkg_tools
  pkg_tool_userdoc --> pkg_llm
  pkg_tool_userdoc --> pkg_output_retention
  pkg_tool_userdoc --> pkg_system_prompt
  pkg_tool_userdoc --> pkg_timeout
  pkg_tool_userdoc --> pkg_tools
  pkg_tool_userdoc --> pkg_userdoc
  pkg_plugin_manager --> pkg_brand
  pkg_plugin_manager --> pkg_hmr
  pkg_plugin_manager --> pkg_host_plugin_inventory
  pkg_plugin_manager --> pkg_llm
  pkg_plugin_manager --> pkg_sandbox
  pkg_plugin_manager --> pkg_sandbox_policy
  pkg_plugin_manager --> pkg_subprocess
  pkg_plugin_manager --> pkg_tools
  pkg_plugin_manager --> pkg_typert_protocol
  pkg_plugin_manager --> pkg_user_approval
  pkg_workspace_dependencies --> pkg_fs
  pkg_workspace_dependencies --> pkg_tools
  pkg_tool_browser_profile --> pkg_agent
  pkg_tool_browser_profile --> pkg_browser_profile
  pkg_tool_browser_profile --> pkg_llm
  pkg_tool_browser_profile --> pkg_session
  pkg_tool_browser_profile --> pkg_system_prompt
  pkg_tool_browser_profile --> pkg_tools
  pkg_compaction_image_offload --> pkg_agent
  pkg_compaction_image_offload --> pkg_compaction
  pkg_compaction_image_offload --> pkg_llm
  pkg_compaction_image_offload --> pkg_session
  pkg_agent_instructions --> pkg_agent
  pkg_agent_instructions --> pkg_fs
  pkg_agent_instructions --> pkg_home_paths
  pkg_agent_instructions --> pkg_llm
  pkg_agent_instructions --> pkg_session
  pkg_agent_instructions --> pkg_session_projection
  pkg_agent_instructions --> pkg_tools
  pkg_agent_instructions --> pkg_working_directory
  pkg_execution_authority --> pkg_agent
  pkg_execution_authority --> pkg_brand
  pkg_execution_authority --> pkg_llm
  pkg_execution_authority --> pkg_session
  pkg_execution_authority --> pkg_tools
  pkg_execution_authority --> pkg_typert_protocol
  pkg_file_reference_local --> pkg_agent
  pkg_file_reference_local --> pkg_file_reference
  pkg_file_reference_local --> pkg_system_prompt
  pkg_file_reference_local --> pkg_tools
  pkg_file_reference_local --> pkg_working_directory
  pkg_tool_present --> pkg_agent
  pkg_tool_present --> pkg_fs
  pkg_tool_present --> pkg_llm
  pkg_tool_present --> pkg_session
  pkg_tool_present --> pkg_session_projection
  pkg_tool_present --> pkg_tools
  pkg_tool_present --> pkg_working_directory
  pkg_workspace_changes --> pkg_agent
  pkg_workspace_changes --> pkg_fs
  pkg_workspace_changes --> pkg_managed_data
  pkg_workspace_changes --> pkg_session
  pkg_workspace_changes --> pkg_session_persistence
  pkg_workspace_changes --> pkg_session_projection
  pkg_workspace_changes --> pkg_subprocess
  pkg_workspace_changes --> pkg_tools
  pkg_workspace_changes --> pkg_working_directory
  pkg_experimental_browser_use_chrome_devtools_mcp --> pkg_agent
  pkg_experimental_browser_use_chrome_devtools_mcp --> pkg_browser_use
  pkg_experimental_browser_use_chrome_devtools_mcp --> pkg_system_prompt
  pkg_experimental_browser_use_chrome_devtools_mcp --> pkg_tools
  pkg_experimental_browser_use_playwright_mcp --> pkg_agent
  pkg_experimental_browser_use_playwright_mcp --> pkg_browser_use
  pkg_experimental_browser_use_playwright_mcp --> pkg_system_prompt
  pkg_experimental_browser_use_playwright_mcp --> pkg_tools
  pkg_experimental_browser_use_runtime --> pkg_agent
  pkg_experimental_browser_use_runtime --> pkg_browser_use
  pkg_experimental_browser_use_runtime --> pkg_system_prompt
  pkg_experimental_browser_use_runtime --> pkg_tools
  pkg_experimental_browser_use_runtime --> pkg_working_directory
  pkg_experimental_browser_use_stagehand_native --> pkg_agent
  pkg_experimental_browser_use_stagehand_native --> pkg_attachment
  pkg_experimental_browser_use_stagehand_native --> pkg_browser_use
  pkg_experimental_browser_use_stagehand_native --> pkg_llm
  pkg_experimental_browser_use_stagehand_native --> pkg_resource_budget
  pkg_experimental_browser_use_stagehand_native --> pkg_session
  pkg_experimental_browser_use_stagehand_native --> pkg_subprocess_local
  pkg_experimental_browser_use_stagehand_native --> pkg_system_prompt
  pkg_experimental_browser_use_stagehand_native --> pkg_tools
  pkg_experimental_worktree --> pkg_agent
  pkg_experimental_worktree --> pkg_fs
  pkg_experimental_worktree --> pkg_llm
  pkg_experimental_worktree --> pkg_sandbox
  pkg_experimental_worktree --> pkg_sandbox_policy
  pkg_experimental_worktree --> pkg_session
  pkg_experimental_worktree --> pkg_session_projection
  pkg_experimental_worktree --> pkg_session_projection_cache
  pkg_experimental_worktree --> pkg_session_query
  pkg_experimental_worktree --> pkg_settings
  pkg_experimental_worktree --> pkg_subprocess
  pkg_experimental_worktree --> pkg_working_directory
  pkg_experimental_worktree --> pkg_workspace
  pkg_repeat_tool_reminder --> pkg_agent
  pkg_repeat_tool_reminder --> pkg_llm
  pkg_repeat_tool_reminder --> pkg_tools
  pkg_tool_call_timeout_policy --> pkg_llm
  pkg_tool_call_timeout_policy --> pkg_timeout
  pkg_tool_call_timeout_policy --> pkg_tools
  pkg_image_generation --> pkg_attachment
  pkg_image_generation --> pkg_llm
  pkg_image_generation --> pkg_model_access
  pkg_image_generation --> pkg_session
  pkg_image_generation --> pkg_settings
  pkg_image_generation --> pkg_typert_protocol
  pkg_image_generation --> pkg_web
  pkg_image_generation --> pkg_web_fetch_http
  pkg_tool_lsp --> pkg_llm
  pkg_tool_lsp --> pkg_lsp
  pkg_tool_lsp --> pkg_system_prompt
  pkg_tool_lsp --> pkg_timeout
  pkg_tool_lsp --> pkg_tools
  pkg_mcp_resources --> pkg_llm
  pkg_mcp_resources --> pkg_scope
  pkg_mcp_resources --> pkg_system_prompt
  pkg_mcp_resources --> pkg_tools
  pkg_session_checkpoint_policy --> pkg_agent
  pkg_session_checkpoint_policy --> pkg_llm
  pkg_session_checkpoint_policy --> pkg_session
  pkg_session_checkpoint_policy --> pkg_session_persistence
  pkg_session_checkpoint_policy --> pkg_tools
  pkg_tool_working_directory --> pkg_tools
  pkg_tool_working_directory --> pkg_working_directory
  pkg_shell_env --> pkg_home_paths
  pkg_shell_env --> pkg_session_persistence
  pkg_shell_env --> pkg_shell
  pkg_shell_env --> pkg_tools
  pkg_tool_bash_persistent --> pkg_agent
  pkg_tool_bash_persistent --> pkg_output_retention
  pkg_tool_bash_persistent --> pkg_terminal
  pkg_tool_bash_persistent --> pkg_timeout
  pkg_tool_bash_persistent --> pkg_tools
  pkg_tool_bash_persistent --> pkg_working_directory
  pkg_tool_pwsh_persistent --> pkg_agent
  pkg_tool_pwsh_persistent --> pkg_output_retention
  pkg_tool_pwsh_persistent --> pkg_terminal
  pkg_tool_pwsh_persistent --> pkg_timeout
  pkg_tool_pwsh_persistent --> pkg_tools
  pkg_tool_pwsh_persistent --> pkg_working_directory
  pkg_ssh --> pkg_agent
  pkg_ssh --> pkg_brand
  pkg_ssh --> pkg_credentials
  pkg_ssh --> pkg_fs
  pkg_ssh --> pkg_fs_local
  pkg_ssh --> pkg_fs_sandbox
  pkg_ssh --> pkg_llm
  pkg_ssh --> pkg_sandbox
  pkg_ssh --> pkg_sandbox_local
  pkg_ssh --> pkg_sandbox_policy
  pkg_ssh --> pkg_session_projection
  pkg_ssh --> pkg_subprocess
  pkg_ssh --> pkg_subprocess_local
  pkg_ssh --> pkg_typert_protocol
  pkg_terminal_bash --> pkg_agent
  pkg_terminal_bash --> pkg_sandbox
  pkg_terminal_bash --> pkg_sandbox_policy
  pkg_terminal_bash --> pkg_session
  pkg_terminal_bash --> pkg_subprocess
  pkg_terminal_bash --> pkg_terminal
  pkg_terminal_bash --> pkg_timeout
  pkg_terminal_bash --> pkg_working_directory
  pkg_llm_replay --> pkg_compaction
  pkg_llm_replay --> pkg_deepseek_llm_api_extensions
  pkg_llm_replay --> pkg_llm
  pkg_llm_replay --> pkg_session
  pkg_llm_replay --> pkg_session_format_catalog
  pkg_tool_testkit --> pkg_llm
  pkg_tool_testkit --> pkg_tools
  pkg_llm_deepseek_api_key --> pkg_credentials
  pkg_llm_deepseek_api_key --> pkg_launch_environment
  pkg_llm_deepseek_api_key --> pkg_llm
  pkg_llm_deepseek_api_key --> pkg_llm_deepseek
  pkg_llm_deepseek_api_key --> pkg_settings
  pkg_llm_pi_ai --> pkg_attachment
  pkg_llm_pi_ai --> pkg_authorization
  pkg_llm_pi_ai --> pkg_credentials
  pkg_llm_pi_ai --> pkg_fs
  pkg_llm_pi_ai --> pkg_image_generation
  pkg_llm_pi_ai --> pkg_launch_environment
  pkg_llm_pi_ai --> pkg_llm
  pkg_llm_pi_ai --> pkg_model_provider_config
  pkg_llm_pi_ai --> pkg_settings
  pkg_llm_pi_ai --> pkg_timeout
  pkg_llm_pi_ai --> pkg_web_search_deepseek
  pkg_llm_pi_ai --> pkg_web_search_perplexity
  pkg_command_goal --> pkg_commands
  pkg_command_goal --> pkg_execution_authority
  pkg_command_goal --> pkg_goal
  pkg_command_goal --> pkg_llm
  pkg_spill_policy --> pkg_attachment
  pkg_spill_policy --> pkg_fs
  pkg_spill_policy --> pkg_llm
  pkg_spill_policy --> pkg_output_retention
  pkg_spill_policy --> pkg_session
  pkg_spill_policy --> pkg_spill
  pkg_spill_policy --> pkg_token_meter
  pkg_spill_policy --> pkg_tools
  pkg_plugin_market --> pkg_plugin_manager
  pkg_plugin_market --> pkg_settings
  pkg_plugin_market --> pkg_tools
  pkg_plugin_market --> pkg_typert_protocol
  pkg_web_app --> pkg_shell_env
  pkg_command_compact --> pkg_commands
  pkg_command_compact --> pkg_compaction
  pkg_command_compact --> pkg_execution_authority
  pkg_compaction_threshold --> pkg_agent
  pkg_compaction_threshold --> pkg_collaboration
  pkg_compaction_threshold --> pkg_scope
  pkg_compaction_threshold --> pkg_session
  pkg_compaction_threshold --> pkg_session_projection
  pkg_compaction_threshold --> pkg_settings
  pkg_compaction_threshold --> pkg_token_meter
  pkg_compaction_threshold --> pkg_typert_protocol
  pkg_compaction_tool_result_pruner --> pkg_compaction
  pkg_compaction_tool_result_pruner --> pkg_llm
  pkg_compaction_tool_result_pruner --> pkg_session
  pkg_compaction_tool_result_pruner --> pkg_token_meter
  pkg_computer_use --> pkg_agent
  pkg_computer_use --> pkg_brand
  pkg_computer_use --> pkg_execution_authority
  pkg_computer_use --> pkg_session
  pkg_computer_use --> pkg_tools
  pkg_experimental_forge_session --> pkg_experimental_forge
  pkg_experimental_forge_session --> pkg_llm
  pkg_experimental_forge_session --> pkg_sandbox_policy
  pkg_experimental_forge_session --> pkg_session
  pkg_experimental_forge_session --> pkg_session_projection
  pkg_experimental_forge_session --> pkg_shell
  pkg_experimental_forge_session --> pkg_shell_env
  pkg_experimental_forge_session --> pkg_tools
  pkg_experimental_tool_verify_host --> pkg_agent
  pkg_experimental_tool_verify_host --> pkg_agent_preset_registry
  pkg_experimental_tool_verify_host --> pkg_credentials
  pkg_experimental_tool_verify_host --> pkg_fs
  pkg_experimental_tool_verify_host --> pkg_sandbox
  pkg_experimental_tool_verify_host --> pkg_sandbox_policy
  pkg_experimental_tool_verify_host --> pkg_session
  pkg_experimental_tool_verify_host --> pkg_ssh
  pkg_experimental_tool_verify_host --> pkg_subprocess
  pkg_experimental_tool_verify_host --> pkg_tools
  pkg_experimental_tool_verify_host --> pkg_user_approval
  pkg_experimental_tool_verify_host --> pkg_working_directory
  pkg_experimental_tool_verify_host --> pkg_workspace_changes
  pkg_experimental_tool_worktree --> pkg_experimental_worktree
  pkg_experimental_tool_worktree --> pkg_tools
  pkg_tool_image_generation --> pkg_attachment
  pkg_tool_image_generation --> pkg_fs
  pkg_tool_image_generation --> pkg_image_generation
  pkg_tool_image_generation --> pkg_llm
  pkg_tool_image_generation --> pkg_sandbox_policy
  pkg_tool_image_generation --> pkg_session
  pkg_tool_image_generation --> pkg_tools
  pkg_tool_image_generation --> pkg_working_directory
  pkg_permission_presets --> pkg_agent
  pkg_permission_presets --> pkg_commands
  pkg_permission_presets --> pkg_execution_authority
  pkg_permission_presets --> pkg_sandbox
  pkg_permission_presets --> pkg_sandbox_policy
  pkg_permission_presets --> pkg_session
  pkg_permission_presets --> pkg_session_projection
  pkg_permission_presets --> pkg_settings
  pkg_permission_presets --> pkg_shell
  pkg_permission_presets --> pkg_typert_protocol
  pkg_permission_presets --> pkg_user_approval
  pkg_user_questions --> pkg_agent
  pkg_user_questions --> pkg_brand
  pkg_user_questions --> pkg_collaboration
  pkg_user_questions --> pkg_execution_authority
  pkg_user_questions --> pkg_llm
  pkg_user_questions --> pkg_scope
  pkg_user_questions --> pkg_session
  pkg_user_questions --> pkg_session_projection
  pkg_user_questions --> pkg_typert_protocol
  pkg_jobs --> pkg_agent
  pkg_jobs --> pkg_brand
  pkg_jobs --> pkg_execution_authority
  pkg_jobs --> pkg_llm
  pkg_jobs --> pkg_session
  pkg_jobs --> pkg_workspace
  pkg_mcp_client --> pkg_agent
  pkg_mcp_client --> pkg_app_boot
  pkg_mcp_client --> pkg_attachment
  pkg_mcp_client --> pkg_credentials
  pkg_mcp_client --> pkg_llm
  pkg_mcp_client --> pkg_mcp_resources
  pkg_mcp_client --> pkg_scope
  pkg_mcp_client --> pkg_subprocess
  pkg_mcp_client --> pkg_subprocess_local
  pkg_mcp_client --> pkg_system_prompt
  pkg_mcp_client --> pkg_timeout
  pkg_mcp_client --> pkg_tools
  pkg_memory --> pkg_agent
  pkg_memory --> pkg_brand
  pkg_memory --> pkg_collaboration
  pkg_memory --> pkg_execution_authority
  pkg_memory --> pkg_session
  pkg_memory --> pkg_settings
  pkg_memory --> pkg_storage_domain
  pkg_memory --> pkg_typert_protocol
  pkg_fs_ssh --> pkg_fs
  pkg_fs_ssh --> pkg_sandbox
  pkg_fs_ssh --> pkg_sandbox_policy
  pkg_fs_ssh --> pkg_ssh
  pkg_sandbox_ssh --> pkg_sandbox
  pkg_sandbox_ssh --> pkg_ssh
  pkg_subprocess_ssh --> pkg_ssh
  pkg_subprocess_ssh --> pkg_subprocess
  pkg_subprocess_ssh --> pkg_subprocess_local
  pkg_agent_loop_testkit --> pkg_agent
  pkg_agent_loop_testkit --> pkg_agent_loop
  pkg_agent_loop_testkit --> pkg_fs_local
  pkg_agent_loop_testkit --> pkg_llm
  pkg_agent_loop_testkit --> pkg_session
  pkg_agent_loop_testkit --> pkg_session_projection
  pkg_agent_loop_testkit --> pkg_system_prompt
  pkg_agent_loop_testkit --> pkg_tools
  pkg_agent_loop_testkit --> pkg_working_directory
  pkg_subagent --> pkg_agent
  pkg_subagent --> pkg_agent_preset_registry
  pkg_subagent --> pkg_attachment
  pkg_subagent --> pkg_brand
  pkg_subagent --> pkg_collaboration
  pkg_subagent --> pkg_execution_authority
  pkg_subagent --> pkg_fs
  pkg_subagent --> pkg_jobs
  pkg_subagent --> pkg_llm
  pkg_subagent --> pkg_managed_data
  pkg_subagent --> pkg_permission_presets
  pkg_subagent --> pkg_resource_budget
  pkg_subagent --> pkg_sandbox
  pkg_subagent --> pkg_sandbox_policy
  pkg_subagent --> pkg_scope
  pkg_subagent --> pkg_session
  pkg_subagent --> pkg_session_persistence
  pkg_subagent --> pkg_session_projection
  pkg_subagent --> pkg_session_projection_cache
  pkg_subagent --> pkg_settings
  pkg_subagent --> pkg_subprocess
  pkg_subagent --> pkg_tools
  pkg_subagent --> pkg_typert_protocol
  pkg_subagent --> pkg_user_approval
  pkg_subagent --> pkg_util_time
  pkg_plan_mode --> pkg_agent
  pkg_plan_mode --> pkg_commands
  pkg_plan_mode --> pkg_execution_authority
  pkg_plan_mode --> pkg_llm
  pkg_plan_mode --> pkg_session
  pkg_plan_mode --> pkg_session_projection
  pkg_plan_mode --> pkg_system_prompt
  pkg_plan_mode --> pkg_tools
  pkg_plan_mode --> pkg_user_questions
  pkg_acp --> pkg_agent
  pkg_acp --> pkg_attachment
  pkg_acp --> pkg_llm
  pkg_acp --> pkg_mcp_client
  pkg_acp --> pkg_session
  pkg_acp --> pkg_session_persistence
  pkg_acp --> pkg_token_meter
  pkg_acp --> pkg_user_approval
  pkg_headless --> pkg_agent
  pkg_headless --> pkg_agent_default_model
  pkg_headless --> pkg_fs
  pkg_headless --> pkg_llm
  pkg_headless --> pkg_permission_presets
  pkg_headless --> pkg_sandbox_policy
  pkg_headless --> pkg_session
  pkg_headless --> pkg_session_query
  pkg_headless --> pkg_user_approval
  pkg_compaction_basic --> pkg_agent
  pkg_compaction_basic --> pkg_commands
  pkg_compaction_basic --> pkg_compaction
  pkg_compaction_basic --> pkg_compaction_threshold
  pkg_compaction_basic --> pkg_compaction_tool_result_pruner
  pkg_compaction_basic --> pkg_llm
  pkg_compaction_basic --> pkg_session
  pkg_compaction_basic --> pkg_token_meter
  pkg_experimental_auto_review --> pkg_agent
  pkg_experimental_auto_review --> pkg_agent_instructions
  pkg_experimental_auto_review --> pkg_execution_authority
  pkg_experimental_auto_review --> pkg_llm
  pkg_experimental_auto_review --> pkg_permission_presets
  pkg_experimental_auto_review --> pkg_session
  pkg_experimental_auto_review --> pkg_tools
  pkg_experimental_auto_review --> pkg_working_directory
  pkg_experimental_claude_code_mods --> pkg_agent
  pkg_experimental_claude_code_mods --> pkg_commands
  pkg_experimental_claude_code_mods --> pkg_fs
  pkg_experimental_claude_code_mods --> pkg_llm
  pkg_experimental_claude_code_mods --> pkg_scope
  pkg_experimental_claude_code_mods --> pkg_session
  pkg_experimental_claude_code_mods --> pkg_session_projection
  pkg_experimental_claude_code_mods --> pkg_storage_domain
  pkg_experimental_claude_code_mods --> pkg_subprocess
  pkg_experimental_claude_code_mods --> pkg_token_meter
  pkg_experimental_claude_code_mods --> pkg_tools
  pkg_experimental_claude_code_mods --> pkg_typert_protocol
  pkg_experimental_claude_code_mods --> pkg_user_questions
  pkg_experimental_claude_code_mods --> pkg_working_directory
  pkg_experimental_computer_use_cua_driver_mcp --> pkg_agent
  pkg_experimental_computer_use_cua_driver_mcp --> pkg_computer_use
  pkg_experimental_computer_use_cua_driver_mcp --> pkg_execution_authority
  pkg_experimental_computer_use_cua_driver_mcp --> pkg_session
  pkg_experimental_computer_use_cua_driver_mcp --> pkg_system_prompt
  pkg_experimental_computer_use_cua_driver_native --> pkg_computer_use
  pkg_experimental_computer_use_cua_driver_native --> pkg_llm
  pkg_experimental_computer_use_cua_driver_native --> pkg_system_prompt
  pkg_experimental_computer_use_cua_driver_native --> pkg_tools
  pkg_experimental_cua_window --> pkg_agent
  pkg_experimental_cua_window --> pkg_computer_use
  pkg_experimental_cua_window --> pkg_execution_authority
  pkg_experimental_cua_window --> pkg_llm
  pkg_experimental_cua_window --> pkg_subprocess
  pkg_experimental_cua_window --> pkg_system_prompt
  pkg_experimental_cua_window --> pkg_tools
  pkg_experimental_cua_window --> pkg_util_values
  pkg_tool_ask_user --> pkg_agent
  pkg_tool_ask_user --> pkg_tools
  pkg_tool_ask_user --> pkg_user_questions
  pkg_jobs_local --> pkg_agent
  pkg_jobs_local --> pkg_execution_authority
  pkg_jobs_local --> pkg_jobs
  pkg_jobs_local --> pkg_scope
  pkg_jobs_local --> pkg_timeout
  pkg_tool_jobs --> pkg_agent
  pkg_tool_jobs --> pkg_execution_authority
  pkg_tool_jobs --> pkg_jobs
  pkg_tool_jobs --> pkg_llm
  pkg_tool_jobs --> pkg_output_retention
  pkg_tool_jobs --> pkg_system_prompt
  pkg_tool_jobs --> pkg_tools
  pkg_mcp_manager --> pkg_mcp_client
  pkg_mcp_manager --> pkg_tools
  pkg_mcp_manager --> pkg_typert_protocol
  pkg_mcp_manager --> pkg_util_values
  pkg_tool_memory --> pkg_agent
  pkg_tool_memory --> pkg_llm
  pkg_tool_memory --> pkg_memory
  pkg_tool_memory --> pkg_system_prompt
  pkg_tool_memory --> pkg_tools
  pkg_tool_memory --> pkg_typert_protocol
  pkg_tool_bash --> pkg_agent
  pkg_tool_bash --> pkg_jobs
  pkg_tool_bash --> pkg_llm
  pkg_tool_bash --> pkg_sandbox
  pkg_tool_bash --> pkg_sandbox_policy
  pkg_tool_bash --> pkg_shell
  pkg_tool_bash --> pkg_shell_env
  pkg_tool_bash --> pkg_subprocess
  pkg_tool_bash --> pkg_system_prompt
  pkg_tool_bash --> pkg_tools
  pkg_tool_bash --> pkg_user_approval
  pkg_tool_bash --> pkg_working_directory
  pkg_tool_pwsh --> pkg_agent
  pkg_tool_pwsh --> pkg_jobs
  pkg_tool_pwsh --> pkg_llm
  pkg_tool_pwsh --> pkg_sandbox
  pkg_tool_pwsh --> pkg_sandbox_policy
  pkg_tool_pwsh --> pkg_shell
  pkg_tool_pwsh --> pkg_shell_env
  pkg_tool_pwsh --> pkg_subprocess
  pkg_tool_pwsh --> pkg_system_prompt
  pkg_tool_pwsh --> pkg_tools
  pkg_tool_pwsh --> pkg_user_approval
  pkg_tool_pwsh --> pkg_working_directory
  pkg_tool_terminal --> pkg_agent
  pkg_tool_terminal --> pkg_jobs
  pkg_tool_terminal --> pkg_llm
  pkg_tool_terminal --> pkg_output_retention
  pkg_tool_terminal --> pkg_system_prompt
  pkg_tool_terminal --> pkg_terminal
  pkg_tool_terminal --> pkg_tools
  pkg_tool_terminal --> pkg_working_directory
  pkg_webhook --> pkg_agent
  pkg_webhook --> pkg_agent_default_model
  pkg_webhook --> pkg_agent_preset_registry
  pkg_webhook --> pkg_execution_authority
  pkg_webhook --> pkg_llm
  pkg_webhook --> pkg_permission_presets
  pkg_webhook --> pkg_session
  pkg_webhook --> pkg_session_title
  pkg_webhook --> pkg_workspace
  pkg_tool_workflow --> pkg_agent
  pkg_tool_workflow --> pkg_jobs
  pkg_tool_workflow --> pkg_llm
  pkg_tool_workflow --> pkg_session
  pkg_tool_workflow --> pkg_system_prompt
  pkg_tool_workflow --> pkg_tools
  pkg_tool_workflow --> pkg_workflow
  pkg_goal_round_driver --> pkg_agent
  pkg_goal_round_driver --> pkg_goal
  pkg_goal_round_driver --> pkg_llm
  pkg_goal_round_driver --> pkg_session
  pkg_goal_round_driver --> pkg_subagent
  pkg_subagent_acp --> pkg_agent
  pkg_subagent_acp --> pkg_brand
  pkg_subagent_acp --> pkg_llm
  pkg_subagent_acp --> pkg_session
  pkg_subagent_acp --> pkg_subagent
  pkg_subagent_acp --> pkg_subprocess
  pkg_subagent_acp --> pkg_timeout
  pkg_subagent_claude_code --> pkg_llm
  pkg_subagent_claude_code --> pkg_session
  pkg_subagent_claude_code --> pkg_subagent
  pkg_subagent_claude_code --> pkg_subprocess
  pkg_subagent_claude_code --> pkg_timeout
  pkg_subagent_codex --> pkg_agent_preset_registry
  pkg_subagent_codex --> pkg_llm
  pkg_subagent_codex --> pkg_resource_budget
  pkg_subagent_codex --> pkg_session
  pkg_subagent_codex --> pkg_ssh
  pkg_subagent_codex --> pkg_subagent
  pkg_subagent_codex --> pkg_subprocess
  pkg_subagent_codex --> pkg_timeout
  pkg_subagent_in_process_driver --> pkg_agent
  pkg_subagent_in_process_driver --> pkg_execution_authority
  pkg_subagent_in_process_driver --> pkg_llm
  pkg_subagent_in_process_driver --> pkg_session
  pkg_subagent_in_process_driver --> pkg_subagent
  pkg_subagent_in_process_driver --> pkg_system_prompt
  pkg_subagent_in_process_driver --> pkg_tools
  pkg_tool_subagent --> pkg_agent
  pkg_tool_subagent --> pkg_agent_preset_registry
  pkg_tool_subagent --> pkg_jobs
  pkg_tool_subagent --> pkg_llm
  pkg_tool_subagent --> pkg_scope
  pkg_tool_subagent --> pkg_session
  pkg_tool_subagent --> pkg_session_projection
  pkg_tool_subagent --> pkg_settings
  pkg_tool_subagent --> pkg_subagent
  pkg_tool_subagent --> pkg_system_prompt
  pkg_tool_subagent --> pkg_tools
  pkg_tool_subagent_control --> pkg_llm
  pkg_tool_subagent_control --> pkg_session
  pkg_tool_subagent_control --> pkg_subagent
  pkg_tool_subagent_control --> pkg_system_prompt
  pkg_tool_subagent_control --> pkg_tools
  pkg_hooks_claude_code --> pkg_agent
  pkg_hooks_claude_code --> pkg_app_boot
  pkg_hooks_claude_code --> pkg_hook_protocol
  pkg_hooks_claude_code --> pkg_llm
  pkg_hooks_claude_code --> pkg_session
  pkg_hooks_claude_code --> pkg_session_persistence
  pkg_hooks_claude_code --> pkg_session_projection
  pkg_hooks_claude_code --> pkg_subagent
  pkg_hooks_claude_code --> pkg_tools
  pkg_hooks_claude_code --> pkg_working_directory
  pkg_session_reference --> pkg_agent
  pkg_session_reference --> pkg_collaboration
  pkg_session_reference --> pkg_compaction
  pkg_session_reference --> pkg_llm
  pkg_session_reference --> pkg_output_retention
  pkg_session_reference --> pkg_session
  pkg_session_reference --> pkg_session_projection
  pkg_session_reference --> pkg_session_projection_cache
  pkg_session_reference --> pkg_session_query
  pkg_session_reference --> pkg_session_title
  pkg_session_reference --> pkg_spill
  pkg_session_reference --> pkg_subagent
  pkg_session_reference --> pkg_system_prompt
  pkg_session_reference --> pkg_typert_protocol
  pkg_tool_document --> pkg_agent
  pkg_tool_document --> pkg_attachment
  pkg_tool_document --> pkg_fs
  pkg_tool_document --> pkg_llm
  pkg_tool_document --> pkg_office_kit
  pkg_tool_document --> pkg_session
  pkg_tool_document --> pkg_skill
  pkg_tool_document --> pkg_subagent
  pkg_tool_document --> pkg_tools
  pkg_tool_document --> pkg_working_directory
  pkg_experimental_agent_team --> pkg_agent
  pkg_experimental_agent_team --> pkg_execution_authority
  pkg_experimental_agent_team --> pkg_llm
  pkg_experimental_agent_team --> pkg_session
  pkg_experimental_agent_team --> pkg_session_persistence
  pkg_experimental_agent_team --> pkg_session_projection
  pkg_experimental_agent_team --> pkg_subagent
  pkg_experimental_agent_team --> pkg_typert_protocol
  pkg_experimental_subagent_oar --> pkg_llm
  pkg_experimental_subagent_oar --> pkg_session
  pkg_experimental_subagent_oar --> pkg_subagent
  pkg_experimental_subagent_oar --> pkg_subprocess
  pkg_experimental_tool_subagent_oar --> pkg_agent
  pkg_experimental_tool_subagent_oar --> pkg_jobs
  pkg_experimental_tool_subagent_oar --> pkg_subagent
  pkg_experimental_tool_subagent_oar --> pkg_tools
  pkg_memory_context --> pkg_agent
  pkg_memory_context --> pkg_execution_authority
  pkg_memory_context --> pkg_llm
  pkg_memory_context --> pkg_memory
  pkg_memory_context --> pkg_session
  pkg_memory_context --> pkg_subagent
  pkg_memory_context --> pkg_tools
  pkg_memory_curation --> pkg_agent
  pkg_memory_curation --> pkg_execution_authority
  pkg_memory_curation --> pkg_llm
  pkg_memory_curation --> pkg_memory
  pkg_memory_curation --> pkg_session
  pkg_memory_curation --> pkg_subagent
  pkg_memory_curation --> pkg_tools
  pkg_memory_curation --> pkg_typert_protocol
  pkg_sdk_protocol --> pkg_commands
  pkg_sdk_protocol --> pkg_llm
  pkg_sdk_protocol --> pkg_session
  pkg_sdk_protocol --> pkg_subagent
  pkg_sdk_protocol --> pkg_user_questions
  pkg_webhook_github --> pkg_credentials
  pkg_webhook_github --> pkg_host_webserver
  pkg_webhook_github --> pkg_session
  pkg_webhook_github --> pkg_webhook
  pkg_tool_ralph --> pkg_agent
  pkg_tool_ralph --> pkg_llm
  pkg_tool_ralph --> pkg_subagent
  pkg_tool_ralph --> pkg_system_prompt
  pkg_tool_ralph --> pkg_tools
  pkg_tool_ralph --> pkg_workflow
  pkg_workflow_ptc --> pkg_agent
  pkg_workflow_ptc --> pkg_execution_authority
  pkg_workflow_ptc --> pkg_llm
  pkg_workflow_ptc --> pkg_ptc_runtime
  pkg_workflow_ptc --> pkg_sandbox
  pkg_workflow_ptc --> pkg_sandbox_policy
  pkg_workflow_ptc --> pkg_session
  pkg_workflow_ptc --> pkg_subagent
  pkg_workflow_ptc --> pkg_tools
  pkg_workflow_ptc --> pkg_workflow
  pkg_workflow_ptc --> pkg_working_directory
  pkg_subagent_fork_in_process --> pkg_agent
  pkg_subagent_fork_in_process --> pkg_session
  pkg_subagent_fork_in_process --> pkg_subagent
  pkg_subagent_fork_in_process --> pkg_subagent_in_process_driver
  pkg_subagent_spawn_in_process --> pkg_subagent
  pkg_subagent_spawn_in_process --> pkg_subagent_in_process_driver
  pkg_agent_spine_demo --> pkg_agent
  pkg_agent_spine_demo --> pkg_agent_instructions
  pkg_agent_spine_demo --> pkg_agent_loop
  pkg_agent_spine_demo --> pkg_goal
  pkg_agent_spine_demo --> pkg_goal_round_driver
  pkg_agent_spine_demo --> pkg_home_paths
  pkg_agent_spine_demo --> pkg_jobs_local
  pkg_agent_spine_demo --> pkg_llm
  pkg_agent_spine_demo --> pkg_llm_retry
  pkg_agent_spine_demo --> pkg_scope
  pkg_agent_spine_demo --> pkg_session
  pkg_agent_spine_demo --> pkg_session_projection
  pkg_agent_spine_demo --> pkg_session_title
  pkg_agent_spine_demo --> pkg_shell_env
  pkg_agent_spine_demo --> pkg_skill
  pkg_agent_spine_demo --> pkg_skill_filesystem
  pkg_agent_spine_demo --> pkg_system_prompt
  pkg_agent_spine_demo --> pkg_tool_bash
  pkg_agent_spine_demo --> pkg_tool_goal
  pkg_agent_spine_demo --> pkg_tool_jobs
  pkg_agent_spine_demo --> pkg_tool_skill
  pkg_agent_spine_demo --> pkg_tools
  pkg_experimental_tool_agent_team --> pkg_agent
  pkg_experimental_tool_agent_team --> pkg_experimental_agent_team
  pkg_experimental_tool_agent_team --> pkg_session
  pkg_experimental_tool_agent_team --> pkg_subagent
  pkg_experimental_tool_agent_team --> pkg_system_prompt
  pkg_experimental_tool_agent_team --> pkg_tools
  pkg_sdk_client --> pkg_llm
  pkg_sdk_client --> pkg_sdk_protocol
  pkg_sdk_client --> pkg_session
  pkg_sdk_jsonrpc_server --> pkg_agent
  pkg_sdk_jsonrpc_server --> pkg_attachment
  pkg_sdk_jsonrpc_server --> pkg_commands
  pkg_sdk_jsonrpc_server --> pkg_goal
  pkg_sdk_jsonrpc_server --> pkg_llm
  pkg_sdk_jsonrpc_server --> pkg_llm_deepseek
  pkg_sdk_jsonrpc_server --> pkg_mcp_manager
  pkg_sdk_jsonrpc_server --> pkg_permission_presets
  pkg_sdk_jsonrpc_server --> pkg_scope
  pkg_sdk_jsonrpc_server --> pkg_sdk_protocol
  pkg_sdk_jsonrpc_server --> pkg_session
  pkg_sdk_jsonrpc_server --> pkg_session_persistence
  pkg_sdk_jsonrpc_server --> pkg_subagent
  pkg_sdk_jsonrpc_server --> pkg_user_approval
  pkg_sdk_jsonrpc_server --> pkg_user_questions
  pkg_sdk_jsonrpc_server --> pkg_util_time
  pkg_sdk_jsonrpc_server --> pkg_working_directory
  pkg_subagent_dsh_sdk --> pkg_agent
  pkg_subagent_dsh_sdk --> pkg_brand
  pkg_subagent_dsh_sdk --> pkg_execution_authority
  pkg_subagent_dsh_sdk --> pkg_llm
  pkg_subagent_dsh_sdk --> pkg_resource_budget
  pkg_subagent_dsh_sdk --> pkg_sdk_client
  pkg_subagent_dsh_sdk --> pkg_session
  pkg_subagent_dsh_sdk --> pkg_subagent
  pkg_subagent_dsh_sdk --> pkg_subprocess
  pkg_acp_demo --> pkg_acp
  pkg_acp_demo --> pkg_agent_instructions
  pkg_acp_demo --> pkg_agent_spine_demo
  pkg_acp_demo --> pkg_app_boot
  pkg_acp_demo --> pkg_session_checkpoint_policy
  pkg_acp_demo --> pkg_session_persistence_jsonl
  pkg_acp_demo --> pkg_session_query
  pkg_acp_demo --> pkg_session_query_sqlite
  pkg_acp_demo --> pkg_tools
  pkg_cordis_host_runner --> pkg_agent
  pkg_cordis_host_runner --> pkg_app_boot
  pkg_cordis_host_runner --> pkg_brand
  pkg_cordis_host_runner --> pkg_collaboration
  pkg_cordis_host_runner --> pkg_execution_authority
  pkg_cordis_host_runner --> pkg_host_apiproxy
  pkg_cordis_host_runner --> pkg_llm
  pkg_cordis_host_runner --> pkg_plugin_manager
  pkg_cordis_host_runner --> pkg_scope
  pkg_cordis_host_runner --> pkg_session
  pkg_cordis_host_runner --> pkg_tools
  pkg_cordis_host_runner --> pkg_typert_protocol
  pkg_host_apiproxy --> pkg_agent_preset_registry
  pkg_host_apiproxy --> pkg_computer_use
  pkg_host_apiproxy --> pkg_cordis_host_runner
  pkg_host_apiproxy --> pkg_execution_authority
  pkg_host_apiproxy --> pkg_plugin_manager
  pkg_host_apiproxy --> pkg_util_time
  pkg_client_connection --> pkg_attachment
  pkg_client_connection --> pkg_commands
  pkg_client_connection --> pkg_credentials
  pkg_client_connection --> pkg_host_apiproxy
  pkg_client_connection --> pkg_host_webserver
  pkg_client_connection --> pkg_llm
  pkg_client_connection --> pkg_session
  pkg_client_connection --> pkg_timeout
  pkg_client_connection --> pkg_tools
  pkg_client_connection --> pkg_util_crypto
  pkg_tool_cordis --> pkg_agent
  pkg_tool_cordis --> pkg_cordis_host_runner
  pkg_tool_cordis --> pkg_llm
  pkg_tool_cordis --> pkg_scope
  pkg_tool_cordis --> pkg_session
  pkg_tool_cordis --> pkg_system_prompt
  pkg_tool_cordis --> pkg_tools
  pkg_gateway_runtime --> pkg_agent
  pkg_gateway_runtime --> pkg_brand
  pkg_gateway_runtime --> pkg_client_connection
  pkg_gateway_runtime --> pkg_execution_authority
  pkg_gateway_runtime --> pkg_host_apiproxy
  pkg_gateway_runtime --> pkg_host_webserver
  pkg_gateway_runtime --> pkg_model_access
  pkg_gateway_runtime --> pkg_resource_budget
  pkg_gateway_runtime --> pkg_session
  pkg_gateway_runtime --> pkg_settings
  pkg_gateway_runtime --> pkg_web
  pkg_gateway_runtime --> pkg_workspace
  pkg_host_frontend_static --> pkg_client_connection
  pkg_host_frontend_static --> pkg_host_webserver
  pkg_userdoc_gateway --> pkg_execution_authority
  pkg_userdoc_gateway --> pkg_gateway_runtime
  pkg_userdoc_gateway --> pkg_home_paths
  pkg_userdoc_gateway --> pkg_session
  pkg_userdoc_gateway --> pkg_userdoc
  pkg_browser_profile_gateway --> pkg_agent
  pkg_browser_profile_gateway --> pkg_browser_profile
  pkg_browser_profile_gateway --> pkg_gateway_runtime
  pkg_browser_profile_gateway --> pkg_session
  pkg_browser_profile_gateway --> pkg_user_questions
  pkg_archive_gateway --> pkg_client_connection
  pkg_archive_gateway --> pkg_gateway_runtime
  pkg_archive_gateway --> pkg_host_apiproxy
  pkg_archive_gateway --> pkg_session
  pkg_archive_gateway --> pkg_session_persistence
  pkg_archive_gateway --> pkg_session_title
  pkg_archive_gateway --> pkg_workspace
  pkg_archive_gateway --> pkg_workspace_changes
  pkg_collaboration_gateway --> pkg_agent
  pkg_collaboration_gateway --> pkg_collaboration
  pkg_collaboration_gateway --> pkg_gateway_runtime
  pkg_collaboration_gateway --> pkg_session
  pkg_gateway_execution --> pkg_agent
  pkg_gateway_execution --> pkg_brand
  pkg_gateway_execution --> pkg_collaboration
  pkg_gateway_execution --> pkg_computer_use
  pkg_gateway_execution --> pkg_execution_authority
  pkg_gateway_execution --> pkg_gateway_runtime
  pkg_gateway_execution --> pkg_goal
  pkg_gateway_execution --> pkg_jobs
  pkg_gateway_execution --> pkg_llm
  pkg_gateway_execution --> pkg_native_command
  pkg_gateway_execution --> pkg_permission_presets
  pkg_gateway_execution --> pkg_plugin_manager
  pkg_gateway_execution --> pkg_resource_budget
  pkg_gateway_execution --> pkg_sandbox_policy
  pkg_gateway_execution --> pkg_session
  pkg_gateway_execution --> pkg_session_projection
  pkg_gateway_execution --> pkg_session_query
  pkg_gateway_execution --> pkg_system_prompt
  pkg_gateway_execution --> pkg_tools
  pkg_gateway_execution --> pkg_typert_protocol
  pkg_gateway_execution --> pkg_user_questions
  pkg_gateway_execution --> pkg_webhook
  pkg_host_userdoc_http --> pkg_client_connection
  pkg_host_userdoc_http --> pkg_collaboration
  pkg_host_userdoc_http --> pkg_gateway_runtime
  pkg_host_userdoc_http --> pkg_userdoc
  pkg_session_persistence_gateway --> pkg_collaboration
  pkg_session_persistence_gateway --> pkg_gateway_runtime
  pkg_session_persistence_gateway --> pkg_session
  pkg_session_persistence_gateway --> pkg_session_format
  pkg_session_persistence_gateway --> pkg_session_persistence
  pkg_thread_messaging --> pkg_agent
  pkg_thread_messaging --> pkg_collaboration
  pkg_thread_messaging --> pkg_execution_authority
  pkg_thread_messaging --> pkg_gateway_runtime
  pkg_thread_messaging --> pkg_host_apiproxy
  pkg_thread_messaging --> pkg_session
  pkg_thread_messaging --> pkg_session_persistence
  pkg_thread_messaging --> pkg_session_projection
  pkg_thread_messaging --> pkg_session_projection_cache
  pkg_thread_messaging --> pkg_session_reference
  pkg_thread_messaging --> pkg_settings
  pkg_thread_messaging --> pkg_tool_subagent_control
  pkg_thread_messaging --> pkg_tools
  pkg_thread_messaging --> pkg_typert_protocol
  pkg_thread_messaging --> pkg_user_questions
  pkg_thread_messaging --> pkg_workspace
  pkg_api_gateway --> pkg_api_remote_access
  pkg_api_gateway --> pkg_attachment
  pkg_api_gateway --> pkg_brand
  pkg_api_gateway --> pkg_client_connection
  pkg_api_gateway --> pkg_deque
  pkg_api_gateway --> pkg_fs
  pkg_api_gateway --> pkg_session
  pkg_api_gateway --> pkg_typert_protocol
  pkg_api_gateway --> pkg_typert_registry
  pkg_api_remote_access --> pkg_api_gateway
  pkg_api_remote_access --> pkg_client_runtime
  pkg_api_remote_access --> pkg_client_ui_renderer
  pkg_api_remote_access --> pkg_host_webserver
  pkg_api_remote_access --> pkg_typert_protocol
  pkg_api_remotes --> pkg_agent
  pkg_api_remotes --> pkg_agent_preset_registry
  pkg_api_remotes --> pkg_api_gateway
  pkg_api_remotes --> pkg_client_connection
  pkg_api_remotes --> pkg_client_ui_plugin_manager
  pkg_api_remotes --> pkg_collaboration
  pkg_api_remotes --> pkg_commands
  pkg_api_remotes --> pkg_compaction_threshold
  pkg_api_remotes --> pkg_computer_use
  pkg_api_remotes --> pkg_cordis_host_runner
  pkg_api_remotes --> pkg_credentials
  pkg_api_remotes --> pkg_deque
  pkg_api_remotes --> pkg_file_reference
  pkg_api_remotes --> pkg_goal
  pkg_api_remotes --> pkg_host_plugin_inventory
  pkg_api_remotes --> pkg_image_generation
  pkg_api_remotes --> pkg_llm
  pkg_api_remotes --> pkg_mcp_manager
  pkg_api_remotes --> pkg_memory
  pkg_api_remotes --> pkg_permission_presets
  pkg_api_remotes --> pkg_plan_mode
  pkg_api_remotes --> pkg_plugin_manager
  pkg_api_remotes --> pkg_plugin_market
  pkg_api_remotes --> pkg_schedule
  pkg_api_remotes --> pkg_scope
  pkg_api_remotes --> pkg_session
  pkg_api_remotes --> pkg_session_persistence
  pkg_api_remotes --> pkg_session_projection
  pkg_api_remotes --> pkg_session_reference
  pkg_api_remotes --> pkg_settings
  pkg_api_remotes --> pkg_subagent
  pkg_api_remotes --> pkg_thread_messaging
  pkg_api_remotes --> pkg_tool_todo
  pkg_api_remotes --> pkg_typert_protocol
  pkg_api_remotes --> pkg_typert_registry
  pkg_api_remotes --> pkg_user_approval
  pkg_api_remotes --> pkg_user_questions
  pkg_api_remotes --> pkg_util_values
  pkg_client_locale --> pkg_api_remotes
  pkg_client_locale --> pkg_client_connection
  pkg_client_locale --> pkg_client_runtime
  pkg_client_locale --> pkg_client_ui_settings
  pkg_client_locale --> pkg_package_manifest
  pkg_client_locale --> pkg_settings
  pkg_client_runtime --> pkg_agent
  pkg_client_runtime --> pkg_api_remotes
  pkg_client_runtime --> pkg_attachment
  pkg_client_runtime --> pkg_client_connection
  pkg_client_runtime --> pkg_commands
  pkg_client_runtime --> pkg_host_apiproxy
  pkg_client_runtime --> pkg_llm
  pkg_client_runtime --> pkg_llm_retry
  pkg_client_runtime --> pkg_permission_presets
  pkg_client_runtime --> pkg_session
  pkg_client_runtime --> pkg_session_projection
  pkg_client_runtime --> pkg_session_title
  pkg_client_runtime --> pkg_tool_executor_ptc
  pkg_client_runtime --> pkg_tools
  pkg_client_runtime --> pkg_typert_protocol
  pkg_client_runtime --> pkg_typert_registry
  pkg_client_runtime --> pkg_util_crypto
  pkg_client_runtime --> pkg_util_workspace_path
  pkg_client_shortcuts --> pkg_brand
  pkg_client_shortcuts --> pkg_client_locale
  pkg_client_shortcuts --> pkg_client_runtime
  pkg_client_shortcuts --> pkg_host_webserver
  pkg_client_shortcuts --> pkg_util_crypto
  pkg_client_shortcuts --> pkg_util_values
  pkg_client_ui_input_trigger --> pkg_client_locale
  pkg_client_ui_input_trigger --> pkg_client_runtime
  pkg_client_ui_input_trigger --> pkg_file_reference
  pkg_client_ui_layout --> pkg_brand
  pkg_client_ui_layout --> pkg_client_locale
  pkg_client_ui_layout --> pkg_client_runtime
  pkg_client_ui_layout --> pkg_client_shortcuts
  pkg_client_ui_layout --> pkg_client_ui_theme
  pkg_client_ui_plugin_manager --> pkg_api_remotes
  pkg_client_ui_plugin_manager --> pkg_client_locale
  pkg_client_ui_plugin_manager --> pkg_client_modules
  pkg_client_ui_plugin_manager --> pkg_client_runtime
  pkg_client_ui_plugin_manager --> pkg_client_ui_input_trigger
  pkg_client_ui_plugin_manager --> pkg_client_ui_layout
  pkg_client_ui_plugin_manager --> pkg_client_ui_renderer
  pkg_client_ui_plugin_manager --> pkg_client_ui_settings
  pkg_client_ui_plugin_manager --> pkg_client_ui_sidebar
  pkg_client_ui_plugin_manager --> pkg_package_manifest
  pkg_client_ui_plugin_manager --> pkg_plugin_manager
  pkg_client_ui_plugin_manager --> pkg_timeout
  pkg_client_ui_plugin_manager --> pkg_typert_protocol
  pkg_client_ui_plugin_manager --> pkg_util_crypto
  pkg_client_ui_plugin_manager --> pkg_util_text_search
  pkg_client_ui_renderer --> pkg_client_connection
  pkg_client_ui_renderer --> pkg_client_locale
  pkg_client_ui_renderer --> pkg_client_runtime
  pkg_client_ui_settings --> pkg_api_remotes
  pkg_client_ui_settings --> pkg_client_connection
  pkg_client_ui_settings --> pkg_client_runtime
  pkg_client_ui_settings --> pkg_settings
  pkg_client_ui_sidebar --> pkg_client_locale
  pkg_client_ui_sidebar --> pkg_client_runtime
  pkg_client_ui_sidebar --> pkg_client_ui_layout
  pkg_client_ui_theme --> pkg_api_remotes
  pkg_client_ui_theme --> pkg_client_connection
  pkg_client_ui_theme --> pkg_client_locale
  pkg_client_ui_theme --> pkg_client_runtime
  pkg_client_ui_theme --> pkg_client_shortcuts
  pkg_client_ui_theme --> pkg_client_ui_settings
  pkg_client_ui_theme --> pkg_host_webserver
  pkg_client_ui_theme --> pkg_settings
  pkg_schedule --> pkg_agent
  pkg_schedule --> pkg_api_remotes
  pkg_schedule --> pkg_brand
  pkg_schedule --> pkg_execution_authority
  pkg_schedule --> pkg_jobs
  pkg_schedule --> pkg_llm
  pkg_schedule --> pkg_resource_budget
  pkg_schedule --> pkg_session
  pkg_schedule --> pkg_session_persistence
  pkg_schedule --> pkg_session_projection
  pkg_schedule --> pkg_storage_domain
  pkg_schedule --> pkg_subagent
  pkg_schedule --> pkg_tools
  pkg_schedule --> pkg_typert_protocol
  pkg_schedule --> pkg_workspace
  pkg_api_remote_desktop_controller --> pkg_agent
  pkg_api_remote_desktop_controller --> pkg_api_gateway
  pkg_api_remote_desktop_controller --> pkg_execution_authority
  pkg_api_remote_desktop_controller --> pkg_gateway_runtime
  pkg_api_remote_desktop_controller --> pkg_remote_desktop
  pkg_api_remote_desktop_controller --> pkg_session
  pkg_api_remote_desktop_controller --> pkg_typert_protocol
  pkg_api_remote_desktop_controller --> pkg_util_values
  pkg_api_terminal_controller --> pkg_agent
  pkg_api_terminal_controller --> pkg_agent_preset_registry
  pkg_api_terminal_controller --> pkg_api_gateway
  pkg_api_terminal_controller --> pkg_brand
  pkg_api_terminal_controller --> pkg_client_connection
  pkg_api_terminal_controller --> pkg_client_runtime
  pkg_api_terminal_controller --> pkg_deque
  pkg_api_terminal_controller --> pkg_execution_authority
  pkg_api_terminal_controller --> pkg_lazy_require
  pkg_api_terminal_controller --> pkg_sandbox_policy
  pkg_api_terminal_controller --> pkg_session
  pkg_api_terminal_controller --> pkg_subprocess
  pkg_api_terminal_controller --> pkg_terminal
  pkg_api_terminal_controller --> pkg_typert_protocol
  pkg_api_terminal_controller --> pkg_util_crypto
  pkg_api_terminal_controller --> pkg_working_directory
  pkg_client_file_upload --> pkg_agent
  pkg_client_file_upload --> pkg_api_remotes
  pkg_client_file_upload --> pkg_attachment
  pkg_client_file_upload --> pkg_brand
  pkg_client_file_upload --> pkg_client_connection
  pkg_client_file_upload --> pkg_collaboration
  pkg_client_file_upload --> pkg_commands
  pkg_client_file_upload --> pkg_host_apiproxy
  pkg_client_file_upload --> pkg_session
  pkg_client_file_upload --> pkg_typert_protocol
  pkg_client_file_upload --> pkg_util_crypto
  pkg_client_ui_conversation --> pkg_agent
  pkg_client_ui_conversation --> pkg_api_remotes
  pkg_client_ui_conversation --> pkg_attachment
  pkg_client_ui_conversation --> pkg_brand
  pkg_client_ui_conversation --> pkg_client_connection
  pkg_client_ui_conversation --> pkg_client_locale
  pkg_client_ui_conversation --> pkg_client_runtime
  pkg_client_ui_conversation --> pkg_client_shortcuts
  pkg_client_ui_conversation --> pkg_client_ui_input_trigger
  pkg_client_ui_conversation --> pkg_client_ui_layout
  pkg_client_ui_conversation --> pkg_client_ui_settings
  pkg_client_ui_conversation --> pkg_client_userdoc_upload
  pkg_client_ui_conversation --> pkg_commands
  pkg_client_ui_conversation --> pkg_compaction
  pkg_client_ui_conversation --> pkg_goal
  pkg_client_ui_conversation --> pkg_llm
  pkg_client_ui_conversation --> pkg_llm_retry
  pkg_client_ui_conversation --> pkg_permission_presets
  pkg_client_ui_conversation --> pkg_plan_mode
  pkg_client_ui_conversation --> pkg_session
  pkg_client_ui_conversation --> pkg_session_stats
  pkg_client_ui_conversation --> pkg_settings
  pkg_client_ui_conversation --> pkg_token_meter
  pkg_client_ui_conversation --> pkg_tool_executor_ptc
  pkg_client_ui_conversation --> pkg_tool_todo
  pkg_client_ui_conversation --> pkg_tools
  pkg_client_ui_conversation --> pkg_userdoc
  pkg_client_ui_conversation --> pkg_util_crypto
  pkg_client_ui_conversation --> pkg_util_workspace_path
  pkg_client_ui_plugin_market --> pkg_api_remotes
  pkg_client_ui_plugin_market --> pkg_client_locale
  pkg_client_ui_plugin_market --> pkg_client_runtime
  pkg_client_ui_plugin_market --> pkg_client_ui_plugin_manager
  pkg_client_ui_plugin_market --> pkg_client_ui_renderer
  pkg_client_ui_plugin_market --> pkg_package_manifest
  pkg_client_ui_plugin_market --> pkg_plugin_manager
  pkg_client_ui_plugin_market --> pkg_plugin_market
  pkg_client_ui_plugin_market --> pkg_plugin_market_index
  pkg_client_ui_reference --> pkg_api_remotes
  pkg_client_ui_reference --> pkg_client_locale
  pkg_client_ui_reference --> pkg_client_runtime
  pkg_client_ui_reference --> pkg_client_ui_input_trigger
  pkg_client_ui_reference --> pkg_file_reference
  pkg_client_ui_reference --> pkg_session_reference
  pkg_client_ui_reference --> pkg_typert_protocol
  pkg_client_ui_settings_general --> pkg_api_remotes
  pkg_client_ui_settings_general --> pkg_client_connection
  pkg_client_ui_settings_general --> pkg_client_locale
  pkg_client_ui_settings_general --> pkg_client_modules
  pkg_client_ui_settings_general --> pkg_client_runtime
  pkg_client_ui_settings_general --> pkg_client_shortcuts
  pkg_client_ui_settings_general --> pkg_client_ui_layout
  pkg_client_ui_settings_general --> pkg_client_ui_settings
  pkg_client_ui_settings_general --> pkg_client_ui_sidebar
  pkg_client_ui_settings_general --> pkg_settings
  pkg_client_ui_settings_models --> pkg_api_remotes
  pkg_client_ui_settings_models --> pkg_client_connection
  pkg_client_ui_settings_models --> pkg_client_locale
  pkg_client_ui_settings_models --> pkg_client_runtime
  pkg_client_ui_settings_models --> pkg_client_ui_settings
  pkg_client_ui_settings_models --> pkg_credentials
  pkg_client_ui_settings_models --> pkg_host_webserver
  pkg_client_ui_settings_models --> pkg_llm
  pkg_client_ui_settings_models --> pkg_settings
  pkg_client_ui_settings_models --> pkg_util_text_search
  pkg_client_ui_settings_plugins --> pkg_api_remotes
  pkg_client_ui_settings_plugins --> pkg_client_connection
  pkg_client_ui_settings_plugins --> pkg_client_locale
  pkg_client_ui_settings_plugins --> pkg_client_runtime
  pkg_client_ui_settings_plugins --> pkg_client_ui_plugin_manager
  pkg_client_ui_settings_plugins --> pkg_client_ui_settings
  pkg_client_ui_settings_unarchive_sessions --> pkg_client_locale
  pkg_client_ui_settings_unarchive_sessions --> pkg_client_runtime
  pkg_client_ui_settings_unarchive_sessions --> pkg_client_ui_settings
  pkg_client_ui_shortcuts --> pkg_client_locale
  pkg_client_ui_shortcuts --> pkg_client_runtime
  pkg_client_ui_shortcuts --> pkg_client_shortcuts
  pkg_client_ui_shortcuts --> pkg_client_ui_layout
  pkg_client_ui_shortcuts --> pkg_client_ui_renderer
  pkg_client_ui_shortcuts --> pkg_client_ui_settings
  pkg_client_ui_shortcuts --> pkg_util_text_search
  pkg_client_ui_usage_alert --> pkg_client_locale
  pkg_client_ui_usage_alert --> pkg_client_runtime
  pkg_client_ui_usage_alert --> pkg_client_ui_layout
  pkg_experimental_inspector --> pkg_app_boot
  pkg_experimental_inspector --> pkg_brand
  pkg_experimental_inspector --> pkg_client_connection
  pkg_experimental_inspector --> pkg_client_locale
  pkg_experimental_inspector --> pkg_client_runtime
  pkg_experimental_inspector --> pkg_client_shortcuts
  pkg_experimental_inspector --> pkg_client_ui_layout
  pkg_experimental_inspector --> pkg_client_ui_renderer
  pkg_experimental_inspector --> pkg_cmdline
  pkg_experimental_inspector --> pkg_collaboration
  pkg_experimental_inspector --> pkg_execution_authority
  pkg_experimental_inspector --> pkg_host_webserver
  pkg_experimental_inspector --> pkg_resource_budget
  pkg_experimental_inspector --> pkg_util_crypto
  pkg_cordis_client_runner --> pkg_api_remotes
  pkg_cordis_client_runner --> pkg_client_connection
  pkg_cordis_client_runner --> pkg_client_modules
  pkg_cordis_client_runner --> pkg_client_runtime
  pkg_cordis_client_runner --> pkg_client_ui_theme
  pkg_project_questions_gateway --> pkg_agent
  pkg_project_questions_gateway --> pkg_api_remotes
  pkg_project_questions_gateway --> pkg_execution_authority
  pkg_project_questions_gateway --> pkg_gateway_runtime
  pkg_project_questions_gateway --> pkg_llm
  pkg_project_questions_gateway --> pkg_session
  pkg_project_questions_gateway --> pkg_session_persistence
  pkg_project_questions_gateway --> pkg_session_persistence_gateway
  pkg_project_questions_gateway --> pkg_user_questions
  pkg_tool_schedule --> pkg_llm
  pkg_tool_schedule --> pkg_schedule
  pkg_tool_schedule --> pkg_subagent
  pkg_tool_schedule --> pkg_tools
  pkg_client_test_runtime --> pkg_api_gateway
  pkg_client_test_runtime --> pkg_client_connection
  pkg_client_test_runtime --> pkg_client_modules
  pkg_client_test_runtime --> pkg_client_runtime
  pkg_client_test_runtime --> pkg_client_ui_renderer
  pkg_client_test_runtime --> pkg_client_ui_slots
  pkg_client_test_runtime --> pkg_client_web
  pkg_client_test_runtime --> pkg_host_apiproxy
  pkg_client_test_runtime --> pkg_remote_mock
  pkg_client_test_runtime --> pkg_typert_protocol
  pkg_client_ui_brand_official --> pkg_client_runtime
  pkg_client_ui_brand_official --> pkg_client_ui_conversation
  pkg_client_ui_brand_official --> pkg_client_ui_sidebar
  pkg_client_ui_commands --> pkg_api_remotes
  pkg_client_ui_commands --> pkg_client_locale
  pkg_client_ui_commands --> pkg_client_runtime
  pkg_client_ui_commands --> pkg_client_ui_conversation
  pkg_client_ui_commands --> pkg_client_ui_input_trigger
  pkg_client_ui_commands --> pkg_commands
  pkg_client_ui_commands --> pkg_util_text_search
  pkg_client_ui_compaction_threshold --> pkg_api_remotes
  pkg_client_ui_compaction_threshold --> pkg_client_locale
  pkg_client_ui_compaction_threshold --> pkg_client_runtime
  pkg_client_ui_compaction_threshold --> pkg_client_ui_conversation
  pkg_client_ui_compaction_threshold --> pkg_compaction_threshold
  pkg_client_ui_goal --> pkg_api_remotes
  pkg_client_ui_goal --> pkg_client_locale
  pkg_client_ui_goal --> pkg_client_runtime
  pkg_client_ui_goal --> pkg_client_ui_conversation
  pkg_client_ui_goal --> pkg_commands
  pkg_client_ui_goal --> pkg_goal
  pkg_client_ui_goal --> pkg_session
  pkg_client_ui_goal --> pkg_typert_protocol
  pkg_client_ui_jobs --> pkg_client_locale
  pkg_client_ui_jobs --> pkg_client_runtime
  pkg_client_ui_jobs --> pkg_client_ui_conversation
  pkg_client_ui_jobs --> pkg_session
  pkg_client_ui_open_in_app --> pkg_client_locale
  pkg_client_ui_open_in_app --> pkg_client_runtime
  pkg_client_ui_open_in_app --> pkg_client_ui_conversation
  pkg_client_ui_open_in_app --> pkg_client_ui_renderer
  pkg_client_ui_sidebar_right --> pkg_brand
  pkg_client_ui_sidebar_right --> pkg_client_connection
  pkg_client_ui_sidebar_right --> pkg_client_locale
  pkg_client_ui_sidebar_right --> pkg_client_runtime
  pkg_client_ui_sidebar_right --> pkg_client_shortcuts
  pkg_client_ui_sidebar_right --> pkg_client_ui_conversation
  pkg_client_ui_sidebar_right --> pkg_client_ui_layout
  pkg_client_ui_sidebar_right --> pkg_client_ui_renderer
  pkg_client_ui_sidebar_right --> pkg_session
  pkg_client_ui_sidebar_right --> pkg_util_crypto
  pkg_client_ui_tool --> pkg_agent
  pkg_client_ui_tool --> pkg_api_remotes
  pkg_client_ui_tool --> pkg_attachment
  pkg_client_ui_tool --> pkg_client_connection
  pkg_client_ui_tool --> pkg_client_locale
  pkg_client_ui_tool --> pkg_client_runtime
  pkg_client_ui_tool --> pkg_client_ui_conversation
  pkg_client_ui_tool --> pkg_host_apiproxy
  pkg_client_ui_tool --> pkg_llm
  pkg_client_ui_tool --> pkg_spill_policy
  pkg_client_ui_tool --> pkg_tool_executor_ptc
  pkg_client_ui_tool --> pkg_tools
  pkg_client_ui_tool --> pkg_user_questions
  pkg_client_ui_trajectory --> pkg_agent
  pkg_client_ui_trajectory --> pkg_attachment
  pkg_client_ui_trajectory --> pkg_client_locale
  pkg_client_ui_trajectory --> pkg_client_runtime
  pkg_client_ui_trajectory --> pkg_client_ui_conversation
  pkg_client_ui_trajectory --> pkg_compaction
  pkg_client_ui_trajectory --> pkg_llm
  pkg_client_ui_trajectory --> pkg_session
  pkg_client_ui_trajectory --> pkg_tool_executor_ptc
  pkg_client_ui_trajectory --> pkg_tools
  pkg_client_ui_workflow_run --> pkg_client_locale
  pkg_client_ui_workflow_run --> pkg_client_runtime
  pkg_client_ui_workflow_run --> pkg_client_ui_conversation
  pkg_client_ui_workflow_run --> pkg_session
  pkg_client_ui_workflow_run --> pkg_tool_workflow
  pkg_client_ui_workflow_run --> pkg_workflow
  pkg_client_ui_workspace --> pkg_agent
  pkg_client_ui_workspace --> pkg_client_connection
  pkg_client_ui_workspace --> pkg_client_locale
  pkg_client_ui_workspace --> pkg_client_runtime
  pkg_client_ui_workspace --> pkg_client_shortcuts
  pkg_client_ui_workspace --> pkg_client_ui_conversation
  pkg_client_ui_workspace --> pkg_client_ui_layout
  pkg_client_ui_workspace --> pkg_client_ui_sidebar
  pkg_client_ui_workspace --> pkg_jobs
  pkg_client_ui_workspace --> pkg_schedule
  pkg_client_ui_workspace --> pkg_subagent
  pkg_client_ui_workspace --> pkg_util_text_search
  pkg_client_ui_workspace --> pkg_util_values
  pkg_client_ui_workspace --> pkg_workspace
  pkg_experimental_client_ui_agent_team --> pkg_api_remotes
  pkg_experimental_client_ui_agent_team --> pkg_client_locale
  pkg_experimental_client_ui_agent_team --> pkg_client_runtime
  pkg_experimental_client_ui_agent_team --> pkg_client_ui_conversation
  pkg_experimental_client_ui_agent_team --> pkg_client_ui_renderer
  pkg_experimental_client_ui_agent_team --> pkg_experimental_agent_team
  pkg_experimental_client_ui_agent_team --> pkg_session
  pkg_experimental_client_ui_agent_team --> pkg_subagent
  pkg_experimental_client_ui_agent_team --> pkg_typert_protocol
  pkg_experimental_client_ui_claude_code_mods --> pkg_api_remotes
  pkg_experimental_client_ui_claude_code_mods --> pkg_client_locale
  pkg_experimental_client_ui_claude_code_mods --> pkg_client_ui_conversation
  pkg_experimental_client_ui_claude_code_mods --> pkg_client_ui_renderer
  pkg_experimental_client_ui_claude_code_mods --> pkg_experimental_claude_code_mods
  pkg_experimental_client_ui_claude_code_mods --> pkg_session
  pkg_experimental_client_ui_claude_code_mods --> pkg_typert_protocol
  pkg_experimental_client_ui_cot_translation --> pkg_api_remotes
  pkg_experimental_client_ui_cot_translation --> pkg_client_locale
  pkg_experimental_client_ui_cot_translation --> pkg_client_runtime
  pkg_experimental_client_ui_cot_translation --> pkg_client_ui_conversation
  pkg_experimental_client_ui_cot_translation --> pkg_client_ui_plugin_manager
  pkg_experimental_client_ui_cot_translation --> pkg_client_ui_renderer
  pkg_experimental_client_ui_cot_translation --> pkg_client_ui_settings
  pkg_experimental_client_ui_cot_translation --> pkg_experimental_translator
  pkg_experimental_client_ui_cot_translation --> pkg_session
  pkg_experimental_client_ui_cot_translation --> pkg_settings
  pkg_experimental_client_ui_cot_translation --> pkg_typert_protocol
  pkg_experimental_client_ui_cot_translation --> pkg_util_values
  pkg_experimental_client_ui_read_aloud --> pkg_api_gateway
  pkg_experimental_client_ui_read_aloud --> pkg_api_remotes
  pkg_experimental_client_ui_read_aloud --> pkg_client_locale
  pkg_experimental_client_ui_read_aloud --> pkg_client_runtime
  pkg_experimental_client_ui_read_aloud --> pkg_client_ui_conversation
  pkg_experimental_client_ui_read_aloud --> pkg_client_ui_plugin_manager
  pkg_experimental_client_ui_read_aloud --> pkg_client_ui_renderer
  pkg_experimental_client_ui_read_aloud --> pkg_experimental_read_aloud
  pkg_experimental_client_ui_read_aloud --> pkg_experimental_text_to_speech
  pkg_experimental_client_ui_read_aloud --> pkg_llm
  pkg_experimental_client_ui_read_aloud --> pkg_session
  pkg_experimental_client_ui_read_aloud --> pkg_typert_protocol
  pkg_experimental_client_ui_slot_inspector --> pkg_client_locale
  pkg_experimental_client_ui_slot_inspector --> pkg_client_runtime
  pkg_experimental_client_ui_slot_inspector --> pkg_client_ui_layout
  pkg_experimental_client_ui_slot_inspector --> pkg_client_ui_renderer
  pkg_experimental_client_ui_slot_inspector --> pkg_experimental_inspector
  pkg_experimental_client_ui_voice_input --> pkg_api_gateway
  pkg_experimental_client_ui_voice_input --> pkg_api_remotes
  pkg_experimental_client_ui_voice_input --> pkg_client_locale
  pkg_experimental_client_ui_voice_input --> pkg_client_runtime
  pkg_experimental_client_ui_voice_input --> pkg_client_ui_conversation
  pkg_experimental_client_ui_voice_input --> pkg_client_ui_input_trigger
  pkg_experimental_client_ui_voice_input --> pkg_client_ui_plugin_manager
  pkg_experimental_client_ui_voice_input --> pkg_client_ui_renderer
  pkg_experimental_client_ui_voice_input --> pkg_experimental_api_speech_to_text
  pkg_experimental_client_ui_voice_input --> pkg_experimental_speech_to_text
  pkg_experimental_client_ui_voice_input --> pkg_session
  pkg_experimental_client_ui_voice_input --> pkg_typert_protocol
  pkg_session_log_export --> pkg_client_connection
  pkg_session_log_export --> pkg_client_locale
  pkg_session_log_export --> pkg_client_runtime
  pkg_session_log_export --> pkg_client_ui_commands
  pkg_session_log_export --> pkg_client_ui_conversation
  pkg_session_log_export --> pkg_client_ui_layout
  pkg_session_log_export --> pkg_client_ui_workspace
  pkg_session_log_export --> pkg_commands
  pkg_client_ui_agent_preset --> pkg_agent_preset_registry
  pkg_client_ui_agent_preset --> pkg_api_remotes
  pkg_client_ui_agent_preset --> pkg_client_connection
  pkg_client_ui_agent_preset --> pkg_client_locale
  pkg_client_ui_agent_preset --> pkg_client_runtime
  pkg_client_ui_agent_preset --> pkg_client_ui_conversation
  pkg_client_ui_agent_preset --> pkg_client_ui_layout
  pkg_client_ui_agent_preset --> pkg_client_ui_plugin_manager
  pkg_client_ui_agent_preset --> pkg_client_ui_settings
  pkg_client_ui_agent_preset --> pkg_client_ui_workspace
  pkg_client_ui_attachment --> pkg_attachment
  pkg_client_ui_attachment --> pkg_client_runtime
  pkg_client_ui_attachment --> pkg_client_ui_conversation
  pkg_client_ui_attachment --> pkg_client_ui_trajectory
  pkg_client_ui_collaboration --> pkg_atomic_write
  pkg_client_ui_collaboration --> pkg_client_connection
  pkg_client_ui_collaboration --> pkg_client_locale
  pkg_client_ui_collaboration --> pkg_client_runtime
  pkg_client_ui_collaboration --> pkg_client_ui_conversation
  pkg_client_ui_collaboration --> pkg_client_ui_layout
  pkg_client_ui_collaboration --> pkg_client_ui_plugin_manager
  pkg_client_ui_collaboration --> pkg_client_ui_settings
  pkg_client_ui_collaboration --> pkg_client_ui_sidebar
  pkg_client_ui_collaboration --> pkg_client_ui_workspace
  pkg_client_ui_collaboration --> pkg_host_webserver
  pkg_client_ui_deliverables --> pkg_client_connection
  pkg_client_ui_deliverables --> pkg_client_locale
  pkg_client_ui_deliverables --> pkg_client_runtime
  pkg_client_ui_deliverables --> pkg_client_ui_conversation
  pkg_client_ui_deliverables --> pkg_client_ui_settings
  pkg_client_ui_deliverables --> pkg_client_ui_sidebar_right
  pkg_client_ui_deliverables --> pkg_client_ui_tool
  pkg_client_ui_deliverables --> pkg_llm
  pkg_client_ui_deliverables --> pkg_session
  pkg_client_ui_deliverables --> pkg_system_prompt
  pkg_client_ui_deliverables --> pkg_tool_present
  pkg_client_ui_deliverables --> pkg_workspace_changes
  pkg_client_ui_directory_picker_browse --> pkg_client_locale
  pkg_client_ui_directory_picker_browse --> pkg_client_runtime
  pkg_client_ui_directory_picker_browse --> pkg_client_ui_workspace
  pkg_client_ui_directory_picker_native --> pkg_client_runtime
  pkg_client_ui_directory_picker_native --> pkg_client_ui_workspace
  pkg_client_ui_image_generation --> pkg_api_remotes
  pkg_client_ui_image_generation --> pkg_attachment
  pkg_client_ui_image_generation --> pkg_client_locale
  pkg_client_ui_image_generation --> pkg_client_runtime
  pkg_client_ui_image_generation --> pkg_client_ui_conversation
  pkg_client_ui_image_generation --> pkg_client_ui_plugin_manager
  pkg_client_ui_image_generation --> pkg_client_ui_settings
  pkg_client_ui_image_generation --> pkg_client_ui_settings_models
  pkg_client_ui_image_generation --> pkg_client_ui_tool
  pkg_client_ui_image_generation --> pkg_image_generation
  pkg_client_ui_memory --> pkg_api_remotes
  pkg_client_ui_memory --> pkg_client_connection
  pkg_client_ui_memory --> pkg_client_locale
  pkg_client_ui_memory --> pkg_client_runtime
  pkg_client_ui_memory --> pkg_client_ui_conversation
  pkg_client_ui_memory --> pkg_client_ui_plugin_manager
  pkg_client_ui_memory --> pkg_client_ui_sidebar_right
  pkg_client_ui_memory --> pkg_client_ui_workspace
  pkg_client_ui_memory --> pkg_memory
  pkg_client_ui_memory --> pkg_session
  pkg_client_ui_model_selection --> pkg_api_remotes
  pkg_client_ui_model_selection --> pkg_client_connection
  pkg_client_ui_model_selection --> pkg_client_locale
  pkg_client_ui_model_selection --> pkg_client_runtime
  pkg_client_ui_model_selection --> pkg_client_ui_commands
  pkg_client_ui_model_selection --> pkg_client_ui_conversation
  pkg_client_ui_model_selection --> pkg_client_ui_input_trigger
  pkg_client_ui_model_selection --> pkg_util_text_search
  pkg_client_ui_permission_presets --> pkg_api_remotes
  pkg_client_ui_permission_presets --> pkg_client_connection
  pkg_client_ui_permission_presets --> pkg_client_locale
  pkg_client_ui_permission_presets --> pkg_client_runtime
  pkg_client_ui_permission_presets --> pkg_client_ui_commands
  pkg_client_ui_permission_presets --> pkg_client_ui_conversation
  pkg_client_ui_permission_presets --> pkg_client_ui_input_trigger
  pkg_client_ui_permission_presets --> pkg_client_ui_renderer
  pkg_client_ui_permission_presets --> pkg_client_ui_settings
  pkg_client_ui_permission_presets --> pkg_permission_presets
  pkg_client_ui_project_activity --> pkg_client_locale
  pkg_client_ui_project_activity --> pkg_client_runtime
  pkg_client_ui_project_activity --> pkg_client_ui_conversation
  pkg_client_ui_project_activity --> pkg_client_ui_sidebar_right
  pkg_client_ui_project_activity --> pkg_session
  pkg_client_ui_remote_desktop --> pkg_api_remote_desktop_controller
  pkg_client_ui_remote_desktop --> pkg_client_locale
  pkg_client_ui_remote_desktop --> pkg_client_runtime
  pkg_client_ui_remote_desktop --> pkg_client_ui_renderer
  pkg_client_ui_remote_desktop --> pkg_client_ui_sidebar_right
  pkg_client_ui_remote_desktop --> pkg_session
  pkg_client_ui_remote_desktop --> pkg_typert_protocol
  pkg_client_ui_schedule --> pkg_api_remotes
  pkg_client_ui_schedule --> pkg_client_connection
  pkg_client_ui_schedule --> pkg_client_locale
  pkg_client_ui_schedule --> pkg_client_runtime
  pkg_client_ui_schedule --> pkg_client_ui_conversation
  pkg_client_ui_schedule --> pkg_client_ui_layout
  pkg_client_ui_schedule --> pkg_client_ui_renderer
  pkg_client_ui_schedule --> pkg_client_ui_sidebar
  pkg_client_ui_schedule --> pkg_client_ui_sidebar_right
  pkg_client_ui_schedule --> pkg_client_ui_tool
  pkg_client_ui_schedule --> pkg_client_ui_workspace
  pkg_client_ui_schedule --> pkg_schedule
  pkg_client_ui_schedule --> pkg_session
  pkg_client_ui_schedule --> pkg_util_text_search
  pkg_client_ui_schedule --> pkg_util_values
  pkg_client_ui_sidebar_browser --> pkg_client_connection
  pkg_client_ui_sidebar_browser --> pkg_client_locale
  pkg_client_ui_sidebar_browser --> pkg_client_runtime
  pkg_client_ui_sidebar_browser --> pkg_client_ui_layout
  pkg_client_ui_sidebar_browser --> pkg_client_ui_renderer
  pkg_client_ui_sidebar_browser --> pkg_client_ui_sidebar_right
  pkg_client_ui_sidebar_browser --> pkg_session
  pkg_client_ui_sidebar_files --> pkg_client_connection
  pkg_client_ui_sidebar_files --> pkg_client_locale
  pkg_client_ui_sidebar_files --> pkg_client_runtime
  pkg_client_ui_sidebar_files --> pkg_client_shortcuts
  pkg_client_ui_sidebar_files --> pkg_client_ui_renderer
  pkg_client_ui_sidebar_files --> pkg_client_ui_sidebar_right
  pkg_client_ui_sidebar_files --> pkg_session
  pkg_client_ui_sidebar_files --> pkg_util_workspace_path
  pkg_client_ui_sidebar_terminal --> pkg_api_remotes
  pkg_client_ui_sidebar_terminal --> pkg_api_terminal_controller
  pkg_client_ui_sidebar_terminal --> pkg_client_locale
  pkg_client_ui_sidebar_terminal --> pkg_client_runtime
  pkg_client_ui_sidebar_terminal --> pkg_client_ui_conversation
  pkg_client_ui_sidebar_terminal --> pkg_client_ui_layout
  pkg_client_ui_sidebar_terminal --> pkg_client_ui_renderer
  pkg_client_ui_sidebar_terminal --> pkg_client_ui_sidebar_right
  pkg_client_ui_sidebar_terminal --> pkg_client_ui_theme
  pkg_client_ui_sidebar_terminal --> pkg_session
  pkg_client_ui_skill --> pkg_api_remotes
  pkg_client_ui_skill --> pkg_client_connection
  pkg_client_ui_skill --> pkg_client_locale
  pkg_client_ui_skill --> pkg_client_runtime
  pkg_client_ui_skill --> pkg_client_ui_conversation
  pkg_client_ui_skill --> pkg_client_ui_input_trigger
  pkg_client_ui_skill --> pkg_client_ui_tool
  pkg_client_ui_skill --> pkg_util_text_search
  pkg_client_ui_subagent --> pkg_client_locale
  pkg_client_ui_subagent --> pkg_client_runtime
  pkg_client_ui_subagent --> pkg_client_ui_conversation
  pkg_client_ui_subagent --> pkg_client_ui_input_trigger
  pkg_client_ui_subagent --> pkg_client_ui_sidebar_right
  pkg_client_ui_subagent --> pkg_subagent
  pkg_client_ui_subagent --> pkg_token_meter
  pkg_client_ui_thread_messaging --> pkg_api_remotes
  pkg_client_ui_thread_messaging --> pkg_client_locale
  pkg_client_ui_thread_messaging --> pkg_client_runtime
  pkg_client_ui_thread_messaging --> pkg_client_ui_conversation
  pkg_client_ui_thread_messaging --> pkg_client_ui_settings
  pkg_client_ui_thread_messaging --> pkg_client_ui_workspace
  pkg_client_ui_thread_messaging --> pkg_thread_messaging
  pkg_client_ui_user_questions --> pkg_api_remotes
  pkg_client_ui_user_questions --> pkg_client_locale
  pkg_client_ui_user_questions --> pkg_client_runtime
  pkg_client_ui_user_questions --> pkg_client_ui_conversation
  pkg_client_ui_user_questions --> pkg_client_ui_renderer
  pkg_client_ui_user_questions --> pkg_client_ui_tool
  pkg_client_ui_user_questions --> pkg_host_apiproxy
  pkg_client_ui_user_questions --> pkg_llm
  pkg_client_ui_user_questions --> pkg_session
  pkg_client_ui_user_questions --> pkg_user_questions
  pkg_client_ui_workbench --> pkg_api_remotes
  pkg_client_ui_workbench --> pkg_client_connection
  pkg_client_ui_workbench --> pkg_client_locale
  pkg_client_ui_workbench --> pkg_client_runtime
  pkg_client_ui_workbench --> pkg_client_shortcuts
  pkg_client_ui_workbench --> pkg_client_ui_conversation
  pkg_client_ui_workbench --> pkg_client_ui_layout
  pkg_client_ui_workbench --> pkg_client_ui_sidebar_right
  pkg_client_ui_workbench --> pkg_client_ui_workspace
  pkg_client_ui_workbench --> pkg_file_reference
  pkg_client_ui_workbench --> pkg_host_webserver
  pkg_experimental_client_ui_forge --> pkg_api_remotes
  pkg_experimental_client_ui_forge --> pkg_brand
  pkg_experimental_client_ui_forge --> pkg_client_connection
  pkg_experimental_client_ui_forge --> pkg_client_locale
  pkg_experimental_client_ui_forge --> pkg_client_runtime
  pkg_experimental_client_ui_forge --> pkg_client_ui_conversation
  pkg_experimental_client_ui_forge --> pkg_client_ui_layout
  pkg_experimental_client_ui_forge --> pkg_client_ui_plugin_manager
  pkg_experimental_client_ui_forge --> pkg_client_ui_renderer
  pkg_experimental_client_ui_forge --> pkg_client_ui_settings
  pkg_experimental_client_ui_forge --> pkg_client_ui_sidebar_right
  pkg_experimental_client_ui_forge --> pkg_client_ui_workspace
  pkg_experimental_client_ui_forge --> pkg_experimental_forge
  pkg_experimental_client_ui_forge --> pkg_experimental_forge_session
  pkg_experimental_client_ui_forge --> pkg_experimental_worktree
  pkg_experimental_client_ui_forge --> pkg_fs
  pkg_experimental_client_ui_forge --> pkg_session
  pkg_experimental_client_ui_forge --> pkg_session_projection
  pkg_experimental_client_ui_forge --> pkg_storage_domain
  pkg_experimental_client_ui_forge --> pkg_timeout
  pkg_experimental_client_ui_forge --> pkg_typert_protocol
  pkg_experimental_client_ui_forge --> pkg_util_values
  pkg_experimental_client_ui_forge --> pkg_util_workspace_path
  pkg_experimental_session_auto_resume --> pkg_agent
  pkg_experimental_session_auto_resume --> pkg_agent_preset_registry
  pkg_experimental_session_auto_resume --> pkg_api_gateway
  pkg_experimental_session_auto_resume --> pkg_api_remote_access
  pkg_experimental_session_auto_resume --> pkg_api_remotes
  pkg_experimental_session_auto_resume --> pkg_brand
  pkg_experimental_session_auto_resume --> pkg_client_connection
  pkg_experimental_session_auto_resume --> pkg_client_locale
  pkg_experimental_session_auto_resume --> pkg_client_runtime
  pkg_experimental_session_auto_resume --> pkg_client_ui_layout
  pkg_experimental_session_auto_resume --> pkg_client_ui_renderer
  pkg_experimental_session_auto_resume --> pkg_client_ui_workspace
  pkg_experimental_session_auto_resume --> pkg_collaboration
  pkg_experimental_session_auto_resume --> pkg_execution_authority
  pkg_experimental_session_auto_resume --> pkg_llm
  pkg_experimental_session_auto_resume --> pkg_session
  pkg_experimental_session_auto_resume --> pkg_session_projection
  pkg_experimental_session_auto_resume --> pkg_storage_domain
  pkg_experimental_session_auto_resume --> pkg_typert_protocol
  pkg_experimental_session_auto_resume --> pkg_workspace
  pkg_experimental_session_inspector --> pkg_client_locale
  pkg_experimental_session_inspector --> pkg_client_runtime
  pkg_experimental_session_inspector --> pkg_client_ui_conversation
  pkg_experimental_session_inspector --> pkg_client_ui_renderer
  pkg_experimental_session_inspector --> pkg_client_ui_sidebar_right
  pkg_experimental_session_inspector --> pkg_llm
  pkg_experimental_session_inspector --> pkg_session
  pkg_experimental_timeline --> pkg_agent
  pkg_experimental_timeline --> pkg_api_remotes
  pkg_experimental_timeline --> pkg_client_connection
  pkg_experimental_timeline --> pkg_client_locale
  pkg_experimental_timeline --> pkg_client_runtime
  pkg_experimental_timeline --> pkg_client_ui_commands
  pkg_experimental_timeline --> pkg_client_ui_conversation
  pkg_experimental_timeline --> pkg_client_ui_plugin_manager
  pkg_experimental_timeline --> pkg_client_ui_renderer
  pkg_experimental_timeline --> pkg_client_ui_settings
  pkg_experimental_timeline --> pkg_client_ui_sidebar_right
  pkg_experimental_timeline --> pkg_client_ui_tool
  pkg_experimental_timeline --> pkg_collaboration
  pkg_experimental_timeline --> pkg_execution_authority
  pkg_experimental_timeline --> pkg_llm
  pkg_experimental_timeline --> pkg_scope
  pkg_experimental_timeline --> pkg_session
  pkg_experimental_timeline --> pkg_session_projection
  pkg_experimental_timeline --> pkg_tools
  pkg_experimental_timeline --> pkg_util_crypto
  pkg_experimental_timeline --> pkg_workspace
  pkg_client_ui_cordis --> pkg_api_remotes
  pkg_client_ui_cordis --> pkg_client_connection
  pkg_client_ui_cordis --> pkg_client_locale
  pkg_client_ui_cordis --> pkg_client_runtime
  pkg_client_ui_cordis --> pkg_client_ui_input_trigger
  pkg_client_ui_cordis --> pkg_client_ui_sidebar
  pkg_client_ui_cordis --> pkg_client_ui_tool
  pkg_client_ui_cordis --> pkg_cordis_client_runner
  pkg_client_ui_documents --> pkg_client_connection
  pkg_client_ui_documents --> pkg_client_locale
  pkg_client_ui_documents --> pkg_client_runtime
  pkg_client_ui_documents --> pkg_client_ui_conversation
  pkg_client_ui_documents --> pkg_client_ui_layout
  pkg_client_ui_documents --> pkg_client_ui_sidebar
  pkg_client_ui_documents --> pkg_client_ui_workbench
  pkg_client_ui_documents --> pkg_client_userdoc_upload
  pkg_client_ui_documents --> pkg_userdoc
  pkg_client_ui_plan --> pkg_api_remotes
  pkg_client_ui_plan --> pkg_client_locale
  pkg_client_ui_plan --> pkg_client_runtime
  pkg_client_ui_plan --> pkg_client_ui_conversation
  pkg_client_ui_plan --> pkg_client_ui_sidebar_right
  pkg_client_ui_plan --> pkg_client_ui_user_questions
  pkg_client_ui_plan --> pkg_llm
  pkg_client_ui_plan --> pkg_plan_mode
  pkg_client_ui_plan --> pkg_session
  pkg_client_ui_plan --> pkg_tool_executor_ptc
  pkg_client_ui_plan --> pkg_tools
  pkg_client_ui_plan --> pkg_util_crypto
  pkg_client_ui_settings_plugin_inventory --> pkg_agent_preset_registry
  pkg_client_ui_settings_plugin_inventory --> pkg_api_remotes
  pkg_client_ui_settings_plugin_inventory --> pkg_client_locale
  pkg_client_ui_settings_plugin_inventory --> pkg_client_modules
  pkg_client_ui_settings_plugin_inventory --> pkg_client_runtime
  pkg_client_ui_settings_plugin_inventory --> pkg_client_ui_agent_preset
  pkg_client_ui_settings_plugin_inventory --> pkg_client_ui_renderer
  pkg_client_ui_settings_plugin_inventory --> pkg_client_ui_settings
  pkg_client_ui_settings_plugin_inventory --> pkg_package_manifest
  pkg_experimental_client_ui_sidechat --> pkg_agent
  pkg_experimental_client_ui_sidechat --> pkg_api_remotes
  pkg_experimental_client_ui_sidechat --> pkg_client_locale
  pkg_experimental_client_ui_sidechat --> pkg_client_runtime
  pkg_experimental_client_ui_sidechat --> pkg_client_shortcuts
  pkg_experimental_client_ui_sidechat --> pkg_client_ui_commands
  pkg_experimental_client_ui_sidechat --> pkg_client_ui_conversation
  pkg_experimental_client_ui_sidechat --> pkg_client_ui_renderer
  pkg_experimental_client_ui_sidechat --> pkg_client_ui_subagent
  pkg_experimental_client_ui_sidechat --> pkg_client_ui_workspace
  pkg_experimental_client_ui_sidechat --> pkg_session
  pkg_experimental_client_ui_sidechat --> pkg_session_projection
  pkg_experimental_client_ui_sidechat --> pkg_system_prompt
  pkg_host_directory_picker_auto --> pkg_client_connection
  pkg_host_directory_picker_auto --> pkg_client_ui_directory_picker_browse
  pkg_host_directory_picker_auto --> pkg_client_ui_directory_picker_native
  pkg_host_directory_picker_auto --> pkg_host_directory_picker_browse
  pkg_host_directory_picker_auto --> pkg_host_directory_picker_native
  pkg_host_directory_picker_auto --> pkg_host_webserver
```

<!-- BEGIN GENERATED module-graph:packages -->
| `package` | `group` | `peerDependencies` |
| --- | --- | --- |
| [`atomic-write`](../packages/util/atomic-write) | `util` | — |
| [`brand`](../packages/util/brand) | `util` | — |
| [`chunked-list`](../packages/util/chunked-list) | `util` | — |
| [`deque`](../packages/util/deque) | `util` | — |
| [`home-paths`](../packages/util/home-paths) | `util` | — |
| [`http-proxy`](../packages/util/http-proxy) | `util` | — |
| [`launch-environment`](../packages/util/launch-environment) | `util` | — |
| [`lazy-require`](../packages/util/lazy-require) | `util` | — |
| [`managed-data`](../packages/util/managed-data) | `util` | — |
| [`native-command`](../packages/util/native-command) | `util` | — |
| [`output-retention`](../packages/util/output-retention) | `util` | — |
| [`package-manifest`](../packages/util/package-manifest) | `util` | — |
| [`plugin-market-index`](../packages/util/plugin-market-index) | `util` | — |
| [`timeout`](../packages/util/timeout) | `util` | — |
| [`util-code-language`](../packages/util/code-language) | `util` | — |
| [`util-crypto`](../packages/util/crypto) | `util` | — |
| [`util-text-search`](../packages/util/text-search) | `util` | — |
| [`util-time`](../packages/util/time) | `util` | — |
| [`util-values`](../packages/util/values) | `util` | — |
| [`util-workspace-path`](../packages/util/workspace-path) | `util` | — |
| [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions) | `llm` | — |
| [`model-access`](../packages/llm/model-access) | `llm` | — |
| [`model-provider-config`](../packages/llm/model-provider-config) | `llm` | — |
| [`scope`](../packages/core/scope) | `core` | — |
| [`fs-patch`](../packages/fs/fs-patch) | `fs` | — |
| [`cmdline`](../packages/boot/cmdline) | `boot` | — |
| [`acp-app`](../packages/bundle/acp-app) | `bundle` | — |
| [`base`](../packages/bundle/base) | `bundle` | — |
| [`sdk-app`](../packages/bundle/sdk-app) | `bundle` | — |
| [`sdk-minimal`](../packages/bundle/sdk-minimal) | `bundle` | — |
| [`sdk-preset`](../packages/bundle/sdk-preset) | `bundle` | — |
| [`client-ui-dockkit`](../packages/client/ui-dockkit) | `client` | — |
| [`client-ui-primitives`](../packages/client/ui-primitives) | `client` | — |
| [`client-ui-slots`](../packages/client/ui-slots) | `client` | — |
| [`client-web`](../packages/client/web) | `client` | — |
| [`office-kit`](../packages/document/office-kit) | `document` | — |
| [`tool-office`](../packages/document/tool-office) | `document` | — |
| [`sdk-jsonrpc-demo`](../packages/examples/jsonrpc-demo) | `examples` | — |
| [`experimental-agent-team-profile`](../packages/experimental/agent-team-profile) | `experimental` | — |
| [`experimental-badge-skill-bundle`](../packages/experimental/badge-skill-bundle) | `experimental` | — |
| [`experimental-cot-translation-bundle`](../packages/experimental/cot-translation-bundle) | `experimental` | — |
| [`experimental-forge`](../packages/experimental/forge) | `experimental` | — |
| [`experimental-inspector-profile`](../packages/experimental/inspector-profile) | `experimental` | — |
| [`experimental-plugin-market-bundle`](../packages/experimental/plugin-market-bundle) | `experimental` | — |
| [`experimental-ralph-bundle`](../packages/experimental/ralph-bundle) | `experimental` | — |
| [`experimental-read-aloud-bundle`](../packages/experimental/read-aloud-bundle) | `experimental` | — |
| [`experimental-schedule-bundle`](../packages/experimental/schedule-bundle) | `experimental` | — |
| [`experimental-session-search`](../packages/experimental/session-search) | `experimental` | — |
| [`experimental-session-titles-bundle`](../packages/experimental/session-titles-bundle) | `experimental` | — |
| [`experimental-terminal-bundle`](../packages/experimental/terminal-bundle) | `experimental` | — |
| [`experimental-voice-input-bundle`](../packages/experimental/voice-input-bundle) | `experimental` | — |
| [`host-directory-picker`](../packages/host/directory-picker) | `host` | — |
| [`host-directory-picker-browse`](../packages/host/directory-picker-browse) | `host` | — |
| [`host-directory-picker-native`](../packages/host/directory-picker-native) | `host` | — |
| [`host-open-in-app`](../packages/host/open-in-app) | `host` | — |
| [`host-webserver`](../packages/host/webserver) | `host` | — |
| [`session-format`](../packages/session/session-format) | `session` | — |
| [`session-format-v0-to-v1`](../packages/session/session-format-v0-to-v1) | `session` | — |
| [`session-format-v1-to-v2`](../packages/session/session-format-v1-to-v2) | `session` | — |
| [`session-format-v2-to-v3`](../packages/session/session-format-v2-to-v3) | `session` | — |
| [`session-format-v3-to-v4`](../packages/session/session-format-v3-to-v4) | `session` | — |
| [`session-format-v4-to-v5`](../packages/session/session-format-v4-to-v5) | `session` | — |
| [`session-format-v5-to-v6`](../packages/session/session-format-v5-to-v6) | `session` | — |
| [`session-format-v6-to-v7`](../packages/session/session-format-v6-to-v7) | `session` | — |
| [`ssh-helper-runtime`](../packages/ssh/ssh-helper-runtime) | `ssh` | — |
| [`storage`](../packages/storage/storage) | `storage` | — |
| [`win32-process`](../packages/subprocess/win32-process) | `subprocess` | — |
| [`llm-mock-server`](../packages/test-support/llm-mock-server) | `test-support` | — |
| [`typert-generator`](../packages/typert/generator) | `typert` | — |
| [`typert-protocol`](../packages/typert/protocol) | `typert` | — |
| [`attachment`](../packages/attachment/attachment) | `attachment` | [`brand`](../packages/util/brand) |
| [`userdoc`](../packages/attachment/userdoc) | `attachment` | [`brand`](../packages/util/brand) |
| [`browser-use`](../packages/browser-use/browser-use) | `browser-use` | [`brand`](../packages/util/brand) |
| [`client-modules`](../packages/client/modules) | `client` | [`host-webserver`](../packages/host/webserver), [`package-manifest`](../packages/util/package-manifest) |
| [`resource-budget`](../packages/context/resource-budget) | `context` | [`brand`](../packages/util/brand) |
| [`credentials`](../packages/credentials/credentials) | `credentials` | [`brand`](../packages/util/brand) |
| [`anonymous-user-id`](../packages/identity/anonymous-user-id) | `identity` | [`brand`](../packages/util/brand), [`home-paths`](../packages/util/home-paths), [`managed-data`](../packages/util/managed-data) |
| [`storage-domain`](../packages/storage/storage-domain) | `storage` | [`storage`](../packages/storage/storage) |
| [`storage-json`](../packages/storage/storage-json) | `storage` | [`managed-data`](../packages/util/managed-data), [`storage`](../packages/storage/storage) |
| [`storage-sqlite`](../packages/storage/storage-sqlite) | `storage` | [`managed-data`](../packages/util/managed-data), [`storage`](../packages/storage/storage) |
| [`remote-mock`](../packages/test-support/remote-mock) | `test-support` | [`typert-protocol`](../packages/typert/protocol) |
| [`typert-registry`](../packages/typert/registry) | `typert` | [`typert-protocol`](../packages/typert/protocol) |
| [`llm`](../packages/llm/llm) | `llm` | [`model-access`](../packages/llm/model-access), [`resource-budget`](../packages/context/resource-budget) |
| [`attachment-local`](../packages/attachment/attachment-local) | `attachment` | [`attachment`](../packages/attachment/attachment), [`home-paths`](../packages/util/home-paths), [`managed-data`](../packages/util/managed-data) |
| [`userdoc-local`](../packages/attachment/userdoc-local) | `attachment` | [`home-paths`](../packages/util/home-paths), [`managed-data`](../packages/util/managed-data), [`userdoc`](../packages/attachment/userdoc) |
| [`client-hmr`](../packages/client/hmr) | `client` | [`client-modules`](../packages/client/modules), [`host-webserver`](../packages/host/webserver) |
| [`client-userdoc-upload`](../packages/client/userdoc-upload) | `client` | [`userdoc`](../packages/attachment/userdoc) |
| [`credentials-local`](../packages/credentials/credentials-local) | `credentials` | [`atomic-write`](../packages/util/atomic-write), [`credentials`](../packages/credentials/credentials), [`home-paths`](../packages/util/home-paths), [`launch-environment`](../packages/util/launch-environment), [`managed-data`](../packages/util/managed-data) |
| [`subprocess`](../packages/subprocess/subprocess) | `subprocess` | [`brand`](../packages/util/brand), [`http-proxy`](../packages/util/http-proxy), [`resource-budget`](../packages/context/resource-budget) |
| [`typert-loader`](../packages/typert/loader) | `typert` | [`typert-registry`](../packages/typert/registry) |
| [`session`](../packages/core/session) | `core` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session-format`](../packages/session/session-format), [`typert-protocol`](../packages/typert/protocol) |
| [`system-prompt`](../packages/core/system-prompt) | `core` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope) |
| [`skill`](../packages/skill/skill) | `skill` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope) |
| [`authorization`](../packages/credentials/authorization) | `credentials` | [`credentials`](../packages/credentials/credentials), [`llm`](../packages/llm/llm) |
| [`experimental-forge-github`](../packages/experimental/forge-github) | `experimental` | [`experimental-forge`](../packages/experimental/forge), [`subprocess`](../packages/subprocess/subprocess) |
| [`experimental-forge-gitlab`](../packages/experimental/forge-gitlab) | `experimental` | [`experimental-forge`](../packages/experimental/forge), [`subprocess`](../packages/subprocess/subprocess) |
| [`lsp`](../packages/lsp/lsp) | `lsp` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm) |
| [`sandbox-windows-acl`](../packages/sandbox/sandbox-windows-acl) | `sandbox` | [`subprocess`](../packages/subprocess/subprocess) |
| [`subprocess-local`](../packages/subprocess/subprocess-local) | `subprocess` | [`resource-budget`](../packages/context/resource-budget), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`skill-badge`](../packages/skill/skill-badge) | `skill` | [`skill`](../packages/skill/skill) |
| [`skill-office`](../packages/skill/skill-office) | `skill` | [`skill`](../packages/skill/skill) |
| [`spill`](../packages/spill/spill) | `spill` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`app-boot`](../packages/boot/app-boot) | `boot` | [`home-paths`](../packages/util/home-paths), [`launch-environment`](../packages/util/launch-environment), [`managed-data`](../packages/util/managed-data), [`system-prompt`](../packages/core/system-prompt) |
| [`browser-profile`](../packages/browser-use/browser-profile) | `browser-use` | [`brand`](../packages/util/brand), [`session`](../packages/core/session) |
| [`collaboration`](../packages/context/collaboration) | `context` | [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`persona`](../packages/preset/persona) | `preset` | [`system-prompt`](../packages/core/system-prompt) |
| [`remote-desktop`](../packages/remote-desktop/remote-desktop) | `remote-desktop` | [`brand`](../packages/util/brand), [`session`](../packages/core/session) |
| [`sandbox`](../packages/sandbox/sandbox) | `sandbox` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`util-values`](../packages/util/values) |
| [`session-format-catalog`](../packages/session/session-format-catalog) | `session` | [`session`](../packages/core/session) |
| [`session-log-deepseek`](../packages/session/session-log-deepseek) | `session` | [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`launch-environment`](../packages/util/launch-environment), [`session`](../packages/core/session) |
| [`session-projection`](../packages/session/session-projection) | `session` | [`session`](../packages/core/session) |
| [`settings`](../packages/settings/settings) | `settings` | [`brand`](../packages/util/brand), [`package-manifest`](../packages/util/package-manifest), [`session`](../packages/core/session) |
| [`session-snapshot`](../packages/test-support/session-snapshot) | `test-support` | [`http-proxy`](../packages/util/http-proxy), [`session`](../packages/core/session) |
| [`agent`](../packages/core/agent) | `core` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`typert-protocol`](../packages/typert/protocol), [`util-values`](../packages/util/values) |
| [`fs`](../packages/fs/fs) | `fs` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox) |
| [`spill-local`](../packages/spill/spill-local) | `spill` | [`spill`](../packages/spill/spill) |
| [`hmr`](../packages/boot/hmr) | `boot` | [`app-boot`](../packages/boot/app-boot), [`cmdline`](../packages/boot/cmdline) |
| [`experimental-speech-to-text`](../packages/experimental/speech-to-text) | `experimental` | [`settings`](../packages/settings/settings) |
| [`experimental-text-to-speech`](../packages/experimental/text-to-speech) | `experimental` | [`settings`](../packages/settings/settings) |
| [`experimental-voice-authorization`](../packages/experimental/voice-authorization) | `experimental` | [`collaboration`](../packages/context/collaboration), [`credentials`](../packages/credentials/credentials), [`session`](../packages/core/session) |
| [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime) | `ptc-runtime` | [`attachment`](../packages/attachment/attachment), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox) |
| [`remote-desktop-stream`](../packages/remote-desktop/remote-desktop-stream) | `remote-desktop` | [`host-webserver`](../packages/host/webserver), [`remote-desktop`](../packages/remote-desktop/remote-desktop) |
| [`remote-desktop-vnc`](../packages/remote-desktop/remote-desktop-vnc) | `remote-desktop` | [`atomic-write`](../packages/util/atomic-write), [`credentials`](../packages/credentials/credentials), [`remote-desktop`](../packages/remote-desktop/remote-desktop), [`session`](../packages/core/session), [`util-values`](../packages/util/values) |
| [`sandbox-local`](../packages/sandbox/sandbox-local) | `sandbox` | [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`session`](../packages/core/session) |
| [`session-persistence`](../packages/session/session-persistence) | `session` | [`brand`](../packages/util/brand), [`session`](../packages/core/session), [`session-format`](../packages/session/session-format), [`session-format-catalog`](../packages/session/session-format-catalog), [`timeout`](../packages/util/timeout), [`util-values`](../packages/util/values) |
| [`session-stats`](../packages/session/session-stats) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`session-title`](../packages/session/session-title) | `session` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`session-turn-outline`](../packages/session/session-turn-outline) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`settings-file`](../packages/settings/settings-file) | `settings` | [`atomic-write`](../packages/util/atomic-write), [`home-paths`](../packages/util/home-paths), [`managed-data`](../packages/util/managed-data), [`settings`](../packages/settings/settings) |
| [`shell`](../packages/shell/shell) | `shell` | [`sandbox`](../packages/sandbox/sandbox), [`settings`](../packages/settings/settings), [`subprocess`](../packages/subprocess/subprocess) |
| [`llm-retry`](../packages/llm/llm-retry) | `llm` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`timeout`](../packages/util/timeout) |
| [`agent-default-model`](../packages/core/agent-default-model) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`settings`](../packages/settings/settings) |
| [`goal`](../packages/goal/goal) | `goal` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`typert-protocol`](../packages/typert/protocol) |
| [`fs-local`](../packages/fs/fs-local) | `fs` | [`fs`](../packages/fs/fs) |
| [`fs-observation-policy`](../packages/fs/fs-observation-policy) | `fs` | [`fs`](../packages/fs/fs) |
| [`skill-filesystem`](../packages/skill/skill-filesystem) | `skill` | [`fs`](../packages/fs/fs), [`home-paths`](../packages/util/home-paths), [`skill`](../packages/skill/skill) |
| [`web`](../packages/web/web) | `web` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`model-access`](../packages/llm/model-access), [`resource-budget`](../packages/context/resource-budget), [`session`](../packages/core/session), [`settings`](../packages/settings/settings) |
| [`config-editor`](../packages/boot/config-editor) | `boot` | [`app-boot`](../packages/boot/app-boot), [`hmr`](../packages/boot/hmr) |
| [`collaboration-context`](../packages/context/collaboration-context) | `context` | [`agent`](../packages/core/agent), [`collaboration`](../packages/context/collaboration), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`file-reference`](../packages/context/file-reference) | `context` | [`agent`](../packages/core/agent), [`typert-protocol`](../packages/typert/protocol) |
| [`harness-dev-context`](../packages/context/harness-dev-context) | `context` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`time-context`](../packages/context/time-context) | `context` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`tmux-context`](../packages/context/tmux-context) | `context` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`shell`](../packages/shell/shell) |
| [`userdoc-context`](../packages/context/userdoc-context) | `context` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`userdoc`](../packages/attachment/userdoc) |
| [`experimental-api-speech-to-text`](../packages/experimental/api-speech-to-text) | `experimental` | [`credentials`](../packages/credentials/credentials), [`experimental-speech-to-text`](../packages/experimental/speech-to-text), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-read-aloud`](../packages/experimental/read-aloud) | `experimental` | [`credentials`](../packages/credentials/credentials), [`experimental-text-to-speech`](../packages/experimental/text-to-speech), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-speech-to-text-deepseek`](../packages/experimental/speech-to-text-deepseek) | `experimental` | [`credentials`](../packages/credentials/credentials), [`experimental-speech-to-text`](../packages/experimental/speech-to-text) |
| [`experimental-speech-to-text-sensevoice`](../packages/experimental/speech-to-text-sensevoice) | `experimental` | [`experimental-speech-to-text`](../packages/experimental/speech-to-text), [`subprocess`](../packages/subprocess/subprocess) |
| [`experimental-text-to-speech-deepseek`](../packages/experimental/text-to-speech-deepseek) | `experimental` | [`credentials`](../packages/credentials/credentials), [`experimental-text-to-speech`](../packages/experimental/text-to-speech) |
| [`experimental-translator`](../packages/experimental/translator) | `experimental` | [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`settings`](../packages/settings/settings), [`timeout`](../packages/util/timeout), [`util-values`](../packages/util/values) |
| [`commands`](../packages/interaction/commands) | `interaction` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`user-approval`](../packages/interaction/user-approval) | `interaction` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`lsp-stdio`](../packages/lsp/lsp-stdio) | `lsp` | [`brand`](../packages/util/brand), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`lsp`](../packages/lsp/lsp), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`agent-preset-registry`](../packages/preset/agent-preset-registry) | `preset` | [`agent`](../packages/core/agent), [`atomic-write`](../packages/util/atomic-write), [`collaboration`](../packages/context/collaboration), [`home-paths`](../packages/util/home-paths), [`managed-data`](../packages/util/managed-data), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`settings`](../packages/settings/settings), [`system-prompt`](../packages/core/system-prompt), [`typert-protocol`](../packages/typert/protocol) |
| [`sandbox-policy`](../packages/sandbox/sandbox-policy) | `sandbox` | [`agent`](../packages/core/agent), [`sandbox`](../packages/sandbox/sandbox), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`session-persistence-jsonl`](../packages/session/session-persistence-jsonl) | `session` | [`managed-data`](../packages/util/managed-data), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence) |
| [`session-persistence-sqlite`](../packages/session/session-persistence-sqlite) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence) |
| [`session-projection-cache`](../packages/session/session-projection-cache) | `session` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain) |
| [`session-telemetry`](../packages/session/session-telemetry) | `session` | [`agent`](../packages/core/agent), [`session`](../packages/core/session) |
| [`session-title-llm`](../packages/session/session-title-llm) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`timeout`](../packages/util/timeout) |
| [`bash-local`](../packages/shell/bash-local) | `shell` | [`settings`](../packages/settings/settings), [`shell`](../packages/shell/shell), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`pwsh-local`](../packages/shell/pwsh-local) | `shell` | [`settings`](../packages/settings/settings), [`shell`](../packages/shell/shell), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`terminal`](../packages/terminal/terminal) | `terminal` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand) |
| [`loader-smoke`](../packages/test-support/loader-smoke) | `test-support` | [`agent`](../packages/core/agent), [`http-proxy`](../packages/util/http-proxy), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`workflow`](../packages/workflow/workflow) | `workflow` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`workspace`](../packages/workspace/workspace) | `workspace` | [`brand`](../packages/util/brand), [`fs`](../packages/fs/fs), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`storage`](../packages/storage/storage), [`storage-domain`](../packages/storage/storage-domain) |
| [`plugin-package-inventory-deepseek`](../packages/llm/plugin-package-inventory-deepseek) | `llm` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`session`](../packages/core/session) |
| [`tools`](../packages/core/tools) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`user-approval`](../packages/interaction/user-approval) |
| [`fs-sandbox`](../packages/fs/fs-sandbox) | `fs` | [`fs`](../packages/fs/fs), [`fs-local`](../packages/fs/fs-local), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy) |
| [`web-fetch-http`](../packages/web/web-fetch-http) | `web` | [`http-proxy`](../packages/util/http-proxy), [`timeout`](../packages/util/timeout), [`web`](../packages/web/web) |
| [`web-search-deepseek`](../packages/web/web-search-deepseek) | `web` | [`agent`](../packages/core/agent), [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`model-access`](../packages/llm/model-access), [`resource-budget`](../packages/context/resource-budget), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`web`](../packages/web/web) |
| [`web-search-exa`](../packages/web/web-search-exa) | `web` | [`launch-environment`](../packages/util/launch-environment), [`web`](../packages/web/web) |
| [`web-search-perplexity`](../packages/web/web-search-perplexity) | `web` | [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`web`](../packages/web/web) |
| [`hook-protocol`](../packages/hooks/hook-protocol) | `hooks` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`shell`](../packages/shell/shell) |
| [`session-query`](../packages/session-query/session-query) | `session-query` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-title`](../packages/session/session-title) |
| [`compaction`](../packages/compaction/compaction) | `compaction` | [`brand`](../packages/util/brand), [`commands`](../packages/interaction/commands), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`experimental-ptc-runtime-python`](../packages/experimental/ptc-runtime-python) | `experimental` | [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`subprocess-local`](../packages/subprocess/subprocess-local), [`timeout`](../packages/util/timeout), [`util-values`](../packages/util/values) |
| [`host-plugin-inventory`](../packages/host/plugin-inventory) | `host` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`brand`](../packages/util/brand), [`typert-protocol`](../packages/typert/protocol) |
| [`agent-preset`](../packages/preset/agent-preset) | `preset` | [`agent-preset-registry`](../packages/preset/agent-preset-registry) |
| [`ptc-runtime-node`](../packages/ptc-runtime/ptc-runtime-node) | `ptc-runtime` | [`fs`](../packages/fs/fs), [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`session-telemetry-otel`](../packages/session/session-telemetry-otel) | `session` | [`anonymous-user-id`](../packages/identity/anonymous-user-id), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-telemetry`](../packages/session/session-telemetry) |
| [`session-title-all-prompts-llm`](../packages/session/session-title-all-prompts-llm) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`session-title-llm`](../packages/session/session-title-llm) |
| [`session-title-first-prompt-llm`](../packages/session/session-title-first-prompt-llm) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`session-title-llm`](../packages/session/session-title-llm) |
| [`working-directory`](../packages/session/working-directory) | `session` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`bash-sandbox`](../packages/shell/bash-sandbox) | `shell` | [`bash-local`](../packages/shell/bash-local), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell) |
| [`pwsh-sandbox`](../packages/shell/pwsh-sandbox) | `shell` | [`pwsh-local`](../packages/shell/pwsh-local), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell) |
| [`llm-deepseek`](../packages/llm/llm-deepseek) | `llm` | [`anonymous-user-id`](../packages/identity/anonymous-user-id), [`atomic-write`](../packages/util/atomic-write), [`attachment`](../packages/attachment/attachment), [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`fs`](../packages/fs/fs), [`home-paths`](../packages/util/home-paths), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`timeout`](../packages/util/timeout), [`web-search-deepseek`](../packages/web/web-search-deepseek) |
| [`token-meter`](../packages/llm/token-meter) | `llm` | [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`llm-retry`](../packages/llm/llm-retry), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`agent-loop`](../packages/core/agent-loop) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`settings`](../packages/settings/settings), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`agent-tool-presentation`](../packages/core/agent-tool-presentation) | `core` | [`tools`](../packages/core/tools) |
| [`tool-executor-native`](../packages/core/tool-executor-native) | `core` | [`tools`](../packages/core/tools) |
| [`tool-executor-ptc`](../packages/core/tool-executor-ptc) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`tool-goal`](../packages/goal/tool-goal) | `goal` | [`agent`](../packages/core/agent), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`tool-fs`](../packages/fs/tool-fs) | `fs` | [`attachment`](../packages/attachment/attachment), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval) |
| [`tool-fs-search`](../packages/fs/tool-fs-search) | `fs` | [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`session`](../packages/core/session), [`spill`](../packages/spill/spill), [`subprocess`](../packages/subprocess/subprocess), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`util-values`](../packages/util/values) |
| [`tool-str-replace-editor`](../packages/fs/tool-str-replace-editor) | `fs` | [`fs`](../packages/fs/fs), [`output-retention`](../packages/util/output-retention), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`tools`](../packages/core/tools) |
| [`tool-skill`](../packages/skill/tool-skill) | `skill` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`skill`](../packages/skill/skill), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-workspace-dependencies`](../packages/skill/tool-workspace-dependencies) | `skill` | [`tools`](../packages/core/tools) |
| [`tool-web`](../packages/web/tool-web) | `web` | [`llm`](../packages/llm/llm), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`util-values`](../packages/util/values), [`web`](../packages/web/web) |
| [`web-deepseek-api`](../packages/web/web-deepseek-api) | `web` | [`agent`](../packages/core/agent), [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`web`](../packages/web/web), [`web-fetch-http`](../packages/web/web-fetch-http) |
| [`tool-todo`](../packages/todo/tool-todo) | `todo` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`tools`](../packages/core/tools) |
| [`hooks-codex`](../packages/hooks/hooks-codex) | `hooks` | [`agent`](../packages/core/agent), [`app-boot`](../packages/boot/app-boot), [`hook-protocol`](../packages/hooks/hook-protocol), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`session-query-sqlite`](../packages/session-query/session-query-sqlite) | `session-query` | [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-query`](../packages/session-query/session-query) |
| [`tool-session-query`](../packages/session-query/tool-session-query) | `session-query` | [`agent`](../packages/core/agent), [`collaboration`](../packages/context/collaboration), [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-query`](../packages/session-query/session-query), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`tool-userdoc`](../packages/attachment/tool-userdoc) | `attachment` | [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`userdoc`](../packages/attachment/userdoc) |
| [`plugin-manager`](../packages/boot/plugin-manager) | `boot` | [`brand`](../packages/util/brand), [`hmr`](../packages/boot/hmr), [`host-plugin-inventory`](../packages/host/plugin-inventory), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-approval`](../packages/interaction/user-approval) |
| [`workspace-dependencies`](../packages/boot/workspace-dependencies) | `boot` | [`fs`](../packages/fs/fs), [`tools`](../packages/core/tools) |
| [`tool-browser-profile`](../packages/browser-use/tool-browser-profile) | `browser-use` | [`agent`](../packages/core/agent), [`browser-profile`](../packages/browser-use/browser-profile), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`compaction-image-offload`](../packages/compaction/compaction-image-offload) | `compaction` | [`agent`](../packages/core/agent), [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`agent-instructions`](../packages/context/agent-instructions) | `context` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`home-paths`](../packages/util/home-paths), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`execution-authority`](../packages/context/execution-authority) | `context` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`file-reference-local`](../packages/context/file-reference-local) | `context` | [`agent`](../packages/core/agent), [`file-reference`](../packages/context/file-reference), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-present`](../packages/deliverables/tool-present) | `deliverables` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`workspace-changes`](../packages/deliverables/workspace-changes) | `deliverables` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`managed-data`](../packages/util/managed-data), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`experimental-browser-use-chrome-devtools-mcp`](../packages/experimental/browser-use-chrome-devtools-mcp) | `experimental` | [`agent`](../packages/core/agent), [`browser-use`](../packages/browser-use/browser-use), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`experimental-browser-use-playwright-mcp`](../packages/experimental/browser-use-playwright-mcp) | `experimental` | [`agent`](../packages/core/agent), [`browser-use`](../packages/browser-use/browser-use), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`experimental-browser-use-runtime`](../packages/experimental/browser-use-runtime) | `experimental` | [`agent`](../packages/core/agent), [`browser-use`](../packages/browser-use/browser-use), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`experimental-browser-use-stagehand-native`](../packages/experimental/browser-use-stagehand-native) | `experimental` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`browser-use`](../packages/browser-use/browser-use), [`llm`](../packages/llm/llm), [`resource-budget`](../packages/context/resource-budget), [`session`](../packages/core/session), [`subprocess-local`](../packages/subprocess/subprocess-local), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`experimental-worktree`](../packages/experimental/worktree) | `experimental` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-query`](../packages/session-query/session-query), [`settings`](../packages/settings/settings), [`subprocess`](../packages/subprocess/subprocess), [`working-directory`](../packages/session/working-directory), [`workspace`](../packages/workspace/workspace) |
| [`repeat-tool-reminder`](../packages/guard/repeat-tool-reminder) | `guard` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`tools`](../packages/core/tools) |
| [`tool-call-timeout-policy`](../packages/guard/timeout-policy) | `guard` | [`llm`](../packages/llm/llm), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`image-generation`](../packages/image/image-generation) | `image` | [`attachment`](../packages/attachment/attachment), [`llm`](../packages/llm/llm), [`model-access`](../packages/llm/model-access), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`typert-protocol`](../packages/typert/protocol), [`web`](../packages/web/web), [`web-fetch-http`](../packages/web/web-fetch-http) |
| [`tool-lsp`](../packages/lsp/tool-lsp) | `lsp` | [`llm`](../packages/llm/llm), [`lsp`](../packages/lsp/lsp), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`mcp-resources`](../packages/mcp/mcp-resources) | `mcp` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`session-checkpoint-policy`](../packages/session/session-checkpoint-policy) | `session` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`tools`](../packages/core/tools) |
| [`tool-working-directory`](../packages/session/tool-working-directory) | `session` | [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`shell-env`](../packages/shell/shell-env) | `shell` | [`home-paths`](../packages/util/home-paths), [`session-persistence`](../packages/session/session-persistence), [`shell`](../packages/shell/shell), [`tools`](../packages/core/tools) |
| [`tool-bash-persistent`](../packages/shell/tool-bash-persistent) | `shell` | [`agent`](../packages/core/agent), [`output-retention`](../packages/util/output-retention), [`terminal`](../packages/terminal/terminal), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-pwsh-persistent`](../packages/shell/tool-pwsh-persistent) | `shell` | [`agent`](../packages/core/agent), [`output-retention`](../packages/util/output-retention), [`terminal`](../packages/terminal/terminal), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`ssh`](../packages/ssh/ssh) | `ssh` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`credentials`](../packages/credentials/credentials), [`fs`](../packages/fs/fs), [`fs-local`](../packages/fs/fs-local), [`fs-sandbox`](../packages/fs/fs-sandbox), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-local`](../packages/sandbox/sandbox-local), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session-projection`](../packages/session/session-projection), [`subprocess`](../packages/subprocess/subprocess), [`subprocess-local`](../packages/subprocess/subprocess-local), [`typert-protocol`](../packages/typert/protocol) |
| [`terminal-bash`](../packages/terminal/terminal-bash) | `terminal` | [`agent`](../packages/core/agent), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`terminal`](../packages/terminal/terminal), [`timeout`](../packages/util/timeout), [`working-directory`](../packages/session/working-directory) |
| [`llm-replay`](../packages/test-support/llm-replay) | `test-support` | [`compaction`](../packages/compaction/compaction), [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-format-catalog`](../packages/session/session-format-catalog) |
| [`tool-testkit`](../packages/test-support/tool-testkit) | `test-support` | [`llm`](../packages/llm/llm), [`tools`](../packages/core/tools) |
| [`llm-deepseek-api-key`](../packages/llm/llm-deepseek-api-key) | `llm` | [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`llm-deepseek`](../packages/llm/llm-deepseek), [`settings`](../packages/settings/settings) |
| [`llm-pi-ai`](../packages/llm/llm-pi-ai) | `llm` | [`attachment`](../packages/attachment/attachment), [`authorization`](../packages/credentials/authorization), [`credentials`](../packages/credentials/credentials), [`fs`](../packages/fs/fs), [`image-generation`](../packages/image/image-generation), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`model-provider-config`](../packages/llm/model-provider-config), [`settings`](../packages/settings/settings), [`timeout`](../packages/util/timeout), [`web-search-deepseek`](../packages/web/web-search-deepseek), [`web-search-perplexity`](../packages/web/web-search-perplexity) |
| [`command-goal`](../packages/goal/command-goal) | `goal` | [`commands`](../packages/interaction/commands), [`execution-authority`](../packages/context/execution-authority), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm) |
| [`spill-policy`](../packages/spill/spill-policy) | `spill` | [`attachment`](../packages/attachment/attachment), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`session`](../packages/core/session), [`spill`](../packages/spill/spill), [`token-meter`](../packages/llm/token-meter), [`tools`](../packages/core/tools) |
| [`plugin-market`](../packages/boot/plugin-market) | `boot` | [`plugin-manager`](../packages/boot/plugin-manager), [`settings`](../packages/settings/settings), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`web-app`](../packages/bundle/web-app) | `bundle` | [`shell-env`](../packages/shell/shell-env) |
| [`command-compact`](../packages/compaction/command-compact) | `compaction` | [`commands`](../packages/interaction/commands), [`compaction`](../packages/compaction/compaction), [`execution-authority`](../packages/context/execution-authority) |
| [`compaction-threshold`](../packages/compaction/compaction-threshold) | `compaction` | [`agent`](../packages/core/agent), [`collaboration`](../packages/context/collaboration), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`settings`](../packages/settings/settings), [`token-meter`](../packages/llm/token-meter), [`typert-protocol`](../packages/typert/protocol) |
| [`compaction-tool-result-pruner`](../packages/compaction/compaction-tool-result-pruner) | `compaction` | [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`token-meter`](../packages/llm/token-meter) |
| [`computer-use`](../packages/computer-use/computer-use) | `computer-use` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`execution-authority`](../packages/context/execution-authority), [`session`](../packages/core/session), [`tools`](../packages/core/tools) |
| [`experimental-forge-session`](../packages/experimental/forge-session) | `experimental` | [`experimental-forge`](../packages/experimental/forge), [`llm`](../packages/llm/llm), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`shell`](../packages/shell/shell), [`shell-env`](../packages/shell/shell-env), [`tools`](../packages/core/tools) |
| [`experimental-tool-verify-host`](../packages/experimental/tool-verify-host) | `experimental` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`credentials`](../packages/credentials/credentials), [`fs`](../packages/fs/fs), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`ssh`](../packages/ssh/ssh), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory), [`workspace-changes`](../packages/deliverables/workspace-changes) |
| [`experimental-tool-worktree`](../packages/experimental/tool-worktree) | `experimental` | [`experimental-worktree`](../packages/experimental/worktree), [`tools`](../packages/core/tools) |
| [`tool-image-generation`](../packages/image/tool-image-generation) | `image` | [`attachment`](../packages/attachment/attachment), [`fs`](../packages/fs/fs), [`image-generation`](../packages/image/image-generation), [`llm`](../packages/llm/llm), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`permission-presets`](../packages/interaction/permission-presets) | `interaction` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`execution-authority`](../packages/context/execution-authority), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`settings`](../packages/settings/settings), [`shell`](../packages/shell/shell), [`typert-protocol`](../packages/typert/protocol), [`user-approval`](../packages/interaction/user-approval) |
| [`user-questions`](../packages/interaction/user-questions) | `interaction` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`typert-protocol`](../packages/typert/protocol) |
| [`jobs`](../packages/jobs/jobs) | `jobs` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`workspace`](../packages/workspace/workspace) |
| [`mcp-client`](../packages/mcp/mcp-client) | `mcp` | [`agent`](../packages/core/agent), [`app-boot`](../packages/boot/app-boot), [`attachment`](../packages/attachment/attachment), [`credentials`](../packages/credentials/credentials), [`llm`](../packages/llm/llm), [`mcp-resources`](../packages/mcp/mcp-resources), [`scope`](../packages/core/scope), [`subprocess`](../packages/subprocess/subprocess), [`subprocess-local`](../packages/subprocess/subprocess-local), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`memory`](../packages/memory/memory) | `memory` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`storage-domain`](../packages/storage/storage-domain), [`typert-protocol`](../packages/typert/protocol) |
| [`fs-ssh`](../packages/ssh/fs-ssh) | `ssh` | [`fs`](../packages/fs/fs), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`ssh`](../packages/ssh/ssh) |
| [`sandbox-ssh`](../packages/ssh/sandbox-ssh) | `ssh` | [`sandbox`](../packages/sandbox/sandbox), [`ssh`](../packages/ssh/ssh) |
| [`subprocess-ssh`](../packages/ssh/subprocess-ssh) | `ssh` | [`ssh`](../packages/ssh/ssh), [`subprocess`](../packages/subprocess/subprocess), [`subprocess-local`](../packages/subprocess/subprocess-local) |
| [`agent-loop-testkit`](../packages/test-support/agent-loop-testkit) | `test-support` | [`agent`](../packages/core/agent), [`agent-loop`](../packages/core/agent-loop), [`fs-local`](../packages/fs/fs-local), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`subagent`](../packages/subagent/subagent) | `subagent` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`attachment`](../packages/attachment/attachment), [`brand`](../packages/util/brand), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`fs`](../packages/fs/fs), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`managed-data`](../packages/util/managed-data), [`permission-presets`](../packages/interaction/permission-presets), [`resource-budget`](../packages/context/resource-budget), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`settings`](../packages/settings/settings), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-approval`](../packages/interaction/user-approval), [`util-time`](../packages/util/time) |
| [`plan-mode`](../packages/plan/plan-mode) | `plan` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-questions`](../packages/interaction/user-questions) |
| [`acp`](../packages/acp/acp) | `acp` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`llm`](../packages/llm/llm), [`mcp-client`](../packages/mcp/mcp-client), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`token-meter`](../packages/llm/token-meter), [`user-approval`](../packages/interaction/user-approval) |
| [`headless`](../packages/bundle/headless) | `bundle` | [`agent`](../packages/core/agent), [`agent-default-model`](../packages/core/agent-default-model), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-query`](../packages/session-query/session-query), [`user-approval`](../packages/interaction/user-approval) |
| [`compaction-basic`](../packages/compaction/compaction-basic) | `compaction` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`compaction`](../packages/compaction/compaction), [`compaction-threshold`](../packages/compaction/compaction-threshold), [`compaction-tool-result-pruner`](../packages/compaction/compaction-tool-result-pruner), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`token-meter`](../packages/llm/token-meter) |
| [`experimental-auto-review`](../packages/experimental/auto-review) | `experimental` | [`agent`](../packages/core/agent), [`agent-instructions`](../packages/context/agent-instructions), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`experimental-claude-code-mods`](../packages/experimental/claude-code-mods) | `experimental` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain), [`subprocess`](../packages/subprocess/subprocess), [`token-meter`](../packages/llm/token-meter), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-questions`](../packages/interaction/user-questions), [`working-directory`](../packages/session/working-directory) |
| [`experimental-computer-use-cua-driver-mcp`](../packages/experimental/computer-use-cua-driver-mcp) | `experimental` | [`agent`](../packages/core/agent), [`computer-use`](../packages/computer-use/computer-use), [`execution-authority`](../packages/context/execution-authority), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt) |
| [`experimental-computer-use-cua-driver-native`](../packages/experimental/computer-use-cua-driver-native) | `experimental` | [`computer-use`](../packages/computer-use/computer-use), [`llm`](../packages/llm/llm), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`experimental-cua-window`](../packages/experimental/cua-window) | `experimental` | [`agent`](../packages/core/agent), [`computer-use`](../packages/computer-use/computer-use), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`subprocess`](../packages/subprocess/subprocess), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`util-values`](../packages/util/values) |
| [`tool-ask-user`](../packages/interaction/tool-ask-user) | `interaction` | [`agent`](../packages/core/agent), [`tools`](../packages/core/tools), [`user-questions`](../packages/interaction/user-questions) |
| [`jobs-local`](../packages/jobs/jobs-local) | `jobs` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`jobs`](../packages/jobs/jobs), [`scope`](../packages/core/scope), [`timeout`](../packages/util/timeout) |
| [`tool-jobs`](../packages/jobs/tool-jobs) | `jobs` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`mcp-manager`](../packages/mcp/mcp-manager) | `mcp` | [`mcp-client`](../packages/mcp/mcp-client), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`util-values`](../packages/util/values) |
| [`tool-memory`](../packages/memory/tool-memory) | `memory` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`memory`](../packages/memory/memory), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`tool-bash`](../packages/shell/tool-bash) | `shell` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell), [`shell-env`](../packages/shell/shell-env), [`subprocess`](../packages/subprocess/subprocess), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`tool-pwsh`](../packages/shell/tool-pwsh) | `shell` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell), [`shell-env`](../packages/shell/shell-env), [`subprocess`](../packages/subprocess/subprocess), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`tool-terminal`](../packages/terminal/tool-terminal) | `terminal` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`system-prompt`](../packages/core/system-prompt), [`terminal`](../packages/terminal/terminal), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`webhook`](../packages/webhook/webhook) | `webhook` | [`agent`](../packages/core/agent), [`agent-default-model`](../packages/core/agent-default-model), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`workspace`](../packages/workspace/workspace) |
| [`tool-workflow`](../packages/workflow/tool-workflow) | `workflow` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`workflow`](../packages/workflow/workflow) |
| [`goal-round-driver`](../packages/goal/goal-round-driver) | `goal` | [`agent`](../packages/core/agent), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent) |
| [`subagent-acp`](../packages/subagent/subagent-acp) | `subagent` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`subagent-claude-code`](../packages/subagent/subagent-claude-code) | `subagent` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`subagent-codex`](../packages/subagent/subagent-codex) | `subagent` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`llm`](../packages/llm/llm), [`resource-budget`](../packages/context/resource-budget), [`session`](../packages/core/session), [`ssh`](../packages/ssh/ssh), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`subagent-in-process-driver`](../packages/subagent/subagent-in-process-driver) | `subagent` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`tool-subagent`](../packages/subagent/tool-subagent) | `subagent` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`settings`](../packages/settings/settings), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`tool-subagent-control`](../packages/subagent/tool-subagent-control) | `subagent` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`hooks-claude-code`](../packages/hooks/hooks-claude-code) | `hooks` | [`agent`](../packages/core/agent), [`app-boot`](../packages/boot/app-boot), [`hook-protocol`](../packages/hooks/hook-protocol), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`session-reference`](../packages/context/session-reference) | `context` | [`agent`](../packages/core/agent), [`collaboration`](../packages/context/collaboration), [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-query`](../packages/session-query/session-query), [`session-title`](../packages/session/session-title), [`spill`](../packages/spill/spill), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`typert-protocol`](../packages/typert/protocol) |
| [`tool-document`](../packages/document/tool-document) | `document` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`office-kit`](../packages/document/office-kit), [`session`](../packages/core/session), [`skill`](../packages/skill/skill), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`experimental-agent-team`](../packages/experimental/agent-team) | `experimental` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`subagent`](../packages/subagent/subagent), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-subagent-oar`](../packages/experimental/subagent-oar) | `experimental` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess) |
| [`experimental-tool-subagent-oar`](../packages/experimental/tool-subagent-oar) | `experimental` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools) |
| [`memory-context`](../packages/memory/memory-context) | `memory` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`memory`](../packages/memory/memory), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools) |
| [`memory-curation`](../packages/memory/memory-curation) | `memory` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`memory`](../packages/memory/memory), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`sdk-protocol`](../packages/sdk/protocol) | `sdk` | [`commands`](../packages/interaction/commands), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`user-questions`](../packages/interaction/user-questions) |
| [`webhook-github`](../packages/webhook/webhook-github) | `webhook` | [`credentials`](../packages/credentials/credentials), [`host-webserver`](../packages/host/webserver), [`session`](../packages/core/session), [`webhook`](../packages/webhook/webhook) |
| [`tool-ralph`](../packages/workflow/tool-ralph) | `workflow` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`workflow`](../packages/workflow/workflow) |
| [`workflow-ptc`](../packages/workflow/workflow-ptc) | `workflow` | [`agent`](../packages/core/agent), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`workflow`](../packages/workflow/workflow), [`working-directory`](../packages/session/working-directory) |
| [`subagent-fork-in-process`](../packages/subagent/subagent-fork-in-process) | `subagent` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subagent-in-process-driver`](../packages/subagent/subagent-in-process-driver) |
| [`subagent-spawn-in-process`](../packages/subagent/subagent-spawn-in-process) | `subagent` | [`subagent`](../packages/subagent/subagent), [`subagent-in-process-driver`](../packages/subagent/subagent-in-process-driver) |
| [`agent-spine-demo`](../packages/examples/agent-spine-demo) | `examples` | [`agent`](../packages/core/agent), [`agent-instructions`](../packages/context/agent-instructions), [`agent-loop`](../packages/core/agent-loop), [`goal`](../packages/goal/goal), [`goal-round-driver`](../packages/goal/goal-round-driver), [`home-paths`](../packages/util/home-paths), [`jobs-local`](../packages/jobs/jobs-local), [`llm`](../packages/llm/llm), [`llm-retry`](../packages/llm/llm-retry), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-title`](../packages/session/session-title), [`shell-env`](../packages/shell/shell-env), [`skill`](../packages/skill/skill), [`skill-filesystem`](../packages/skill/skill-filesystem), [`system-prompt`](../packages/core/system-prompt), [`tool-bash`](../packages/shell/tool-bash), [`tool-goal`](../packages/goal/tool-goal), [`tool-jobs`](../packages/jobs/tool-jobs), [`tool-skill`](../packages/skill/tool-skill), [`tools`](../packages/core/tools) |
| [`experimental-tool-agent-team`](../packages/experimental/tool-agent-team) | `experimental` | [`agent`](../packages/core/agent), [`experimental-agent-team`](../packages/experimental/agent-team), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`sdk-client`](../packages/sdk/client) | `sdk` | [`llm`](../packages/llm/llm), [`sdk-protocol`](../packages/sdk/protocol), [`session`](../packages/core/session) |
| [`sdk-jsonrpc-server`](../packages/sdk/server) | `sdk` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`commands`](../packages/interaction/commands), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`llm-deepseek`](../packages/llm/llm-deepseek), [`mcp-manager`](../packages/mcp/mcp-manager), [`permission-presets`](../packages/interaction/permission-presets), [`scope`](../packages/core/scope), [`sdk-protocol`](../packages/sdk/protocol), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`subagent`](../packages/subagent/subagent), [`user-approval`](../packages/interaction/user-approval), [`user-questions`](../packages/interaction/user-questions), [`util-time`](../packages/util/time), [`working-directory`](../packages/session/working-directory) |
| [`subagent-dsh-sdk`](../packages/subagent/subagent-dsh-sdk) | `subagent` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`resource-budget`](../packages/context/resource-budget), [`sdk-client`](../packages/sdk/client), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess) |
| [`acp-demo`](../packages/examples/acp-demo) | `examples` | [`acp`](../packages/acp/acp), [`agent-instructions`](../packages/context/agent-instructions), [`agent-spine-demo`](../packages/examples/agent-spine-demo), [`app-boot`](../packages/boot/app-boot), [`session-checkpoint-policy`](../packages/session/session-checkpoint-policy), [`session-persistence-jsonl`](../packages/session/session-persistence-jsonl), [`session-query`](../packages/session-query/session-query), [`session-query-sqlite`](../packages/session-query/session-query-sqlite), [`tools`](../packages/core/tools) |
| [`cordis-host-runner`](../packages/extensions/cordis-host-runner) | `extensions` | [`agent`](../packages/core/agent), [`app-boot`](../packages/boot/app-boot), [`brand`](../packages/util/brand), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`host-apiproxy`](../packages/host/apiproxy), [`llm`](../packages/llm/llm), [`plugin-manager`](../packages/boot/plugin-manager), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`host-apiproxy`](../packages/host/apiproxy) | `host` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`computer-use`](../packages/computer-use/computer-use), [`cordis-host-runner`](../packages/extensions/cordis-host-runner), [`execution-authority`](../packages/context/execution-authority), [`plugin-manager`](../packages/boot/plugin-manager), [`util-time`](../packages/util/time) |
| [`client-connection`](../packages/client/connection) | `client` | [`attachment`](../packages/attachment/attachment), [`commands`](../packages/interaction/commands), [`credentials`](../packages/credentials/credentials), [`host-apiproxy`](../packages/host/apiproxy), [`host-webserver`](../packages/host/webserver), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`util-crypto`](../packages/util/crypto) |
| [`tool-cordis`](../packages/extensions/tool-cordis) | `extensions` | [`agent`](../packages/core/agent), [`cordis-host-runner`](../packages/extensions/cordis-host-runner), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`gateway-runtime`](../packages/context/gateway-runtime) | `context` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`execution-authority`](../packages/context/execution-authority), [`host-apiproxy`](../packages/host/apiproxy), [`host-webserver`](../packages/host/webserver), [`model-access`](../packages/llm/model-access), [`resource-budget`](../packages/context/resource-budget), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`web`](../packages/web/web), [`workspace`](../packages/workspace/workspace) |
| [`host-frontend-static`](../packages/host/frontend-static) | `host` | [`client-connection`](../packages/client/connection), [`host-webserver`](../packages/host/webserver) |
| [`userdoc-gateway`](../packages/attachment/userdoc-gateway) | `attachment` | [`execution-authority`](../packages/context/execution-authority), [`gateway-runtime`](../packages/context/gateway-runtime), [`home-paths`](../packages/util/home-paths), [`session`](../packages/core/session), [`userdoc`](../packages/attachment/userdoc) |
| [`browser-profile-gateway`](../packages/browser-use/browser-profile-gateway) | `browser-use` | [`agent`](../packages/core/agent), [`browser-profile`](../packages/browser-use/browser-profile), [`gateway-runtime`](../packages/context/gateway-runtime), [`session`](../packages/core/session), [`user-questions`](../packages/interaction/user-questions) |
| [`archive-gateway`](../packages/context/archive-gateway) | `context` | [`client-connection`](../packages/client/connection), [`gateway-runtime`](../packages/context/gateway-runtime), [`host-apiproxy`](../packages/host/apiproxy), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-title`](../packages/session/session-title), [`workspace`](../packages/workspace/workspace), [`workspace-changes`](../packages/deliverables/workspace-changes) |
| [`collaboration-gateway`](../packages/context/collaboration-gateway) | `context` | [`agent`](../packages/core/agent), [`collaboration`](../packages/context/collaboration), [`gateway-runtime`](../packages/context/gateway-runtime), [`session`](../packages/core/session) |
| [`gateway-execution`](../packages/context/gateway-execution) | `context` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`collaboration`](../packages/context/collaboration), [`computer-use`](../packages/computer-use/computer-use), [`execution-authority`](../packages/context/execution-authority), [`gateway-runtime`](../packages/context/gateway-runtime), [`goal`](../packages/goal/goal), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`native-command`](../packages/util/native-command), [`permission-presets`](../packages/interaction/permission-presets), [`plugin-manager`](../packages/boot/plugin-manager), [`resource-budget`](../packages/context/resource-budget), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-query`](../packages/session-query/session-query), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-questions`](../packages/interaction/user-questions), [`webhook`](../packages/webhook/webhook) |
| [`host-userdoc-http`](../packages/host/userdoc-http) | `host` | [`client-connection`](../packages/client/connection), [`collaboration`](../packages/context/collaboration), [`gateway-runtime`](../packages/context/gateway-runtime), [`userdoc`](../packages/attachment/userdoc) |
| [`session-persistence-gateway`](../packages/session/session-persistence-gateway) | `session` | [`collaboration`](../packages/context/collaboration), [`gateway-runtime`](../packages/context/gateway-runtime), [`session`](../packages/core/session), [`session-format`](../packages/session/session-format), [`session-persistence`](../packages/session/session-persistence) |
| [`thread-messaging`](../packages/session/thread-messaging) | `session` | [`agent`](../packages/core/agent), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`gateway-runtime`](../packages/context/gateway-runtime), [`host-apiproxy`](../packages/host/apiproxy), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-reference`](../packages/context/session-reference), [`settings`](../packages/settings/settings), [`tool-subagent-control`](../packages/subagent/tool-subagent-control), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-questions`](../packages/interaction/user-questions), [`workspace`](../packages/workspace/workspace) |
| [`api-gateway`](../packages/api/gateway) | `api` | [`api-remote-access`](../packages/api/remote-access), [`attachment`](../packages/attachment/attachment), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`deque`](../packages/util/deque), [`fs`](../packages/fs/fs), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol), [`typert-registry`](../packages/typert/registry) |
| [`api-remote-access`](../packages/api/remote-access) | `api` | [`api-gateway`](../packages/api/gateway), [`client-runtime`](../packages/client/runtime), [`client-ui-renderer`](../packages/client/ui-renderer), [`host-webserver`](../packages/host/webserver), [`typert-protocol`](../packages/typert/protocol) |
| [`api-remotes`](../packages/api/remotes) | `api` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`api-gateway`](../packages/api/gateway), [`client-connection`](../packages/client/connection), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`collaboration`](../packages/context/collaboration), [`commands`](../packages/interaction/commands), [`compaction-threshold`](../packages/compaction/compaction-threshold), [`computer-use`](../packages/computer-use/computer-use), [`cordis-host-runner`](../packages/extensions/cordis-host-runner), [`credentials`](../packages/credentials/credentials), [`deque`](../packages/util/deque), [`file-reference`](../packages/context/file-reference), [`goal`](../packages/goal/goal), [`host-plugin-inventory`](../packages/host/plugin-inventory), [`image-generation`](../packages/image/image-generation), [`llm`](../packages/llm/llm), [`mcp-manager`](../packages/mcp/mcp-manager), [`memory`](../packages/memory/memory), [`permission-presets`](../packages/interaction/permission-presets), [`plan-mode`](../packages/plan/plan-mode), [`plugin-manager`](../packages/boot/plugin-manager), [`plugin-market`](../packages/boot/plugin-market), [`schedule`](../packages/schedule/schedule), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-reference`](../packages/context/session-reference), [`settings`](../packages/settings/settings), [`subagent`](../packages/subagent/subagent), [`thread-messaging`](../packages/session/thread-messaging), [`tool-todo`](../packages/todo/tool-todo), [`typert-protocol`](../packages/typert/protocol), [`typert-registry`](../packages/typert/registry), [`user-approval`](../packages/interaction/user-approval), [`user-questions`](../packages/interaction/user-questions), [`util-values`](../packages/util/values) |
| [`client-locale`](../packages/client/locale) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-runtime`](../packages/client/runtime), [`client-ui-settings`](../packages/client/ui-settings), [`package-manifest`](../packages/util/package-manifest), [`settings`](../packages/settings/settings) |
| [`client-runtime`](../packages/client/runtime) | `client` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`attachment`](../packages/attachment/attachment), [`client-connection`](../packages/client/connection), [`commands`](../packages/interaction/commands), [`host-apiproxy`](../packages/host/apiproxy), [`llm`](../packages/llm/llm), [`llm-retry`](../packages/llm/llm-retry), [`permission-presets`](../packages/interaction/permission-presets), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-title`](../packages/session/session-title), [`tool-executor-ptc`](../packages/core/tool-executor-ptc), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`typert-registry`](../packages/typert/registry), [`util-crypto`](../packages/util/crypto), [`util-workspace-path`](../packages/util/workspace-path) |
| [`client-shortcuts`](../packages/client/shortcuts) | `client` | [`brand`](../packages/util/brand), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`host-webserver`](../packages/host/webserver), [`util-crypto`](../packages/util/crypto), [`util-values`](../packages/util/values) |
| [`client-ui-input-trigger`](../packages/client/ui-input-trigger) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`file-reference`](../packages/context/file-reference) |
| [`client-ui-layout`](../packages/client/ui-layout) | `client` | [`brand`](../packages/util/brand), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-theme`](../packages/client/ui-theme) |
| [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-modules`](../packages/client/modules), [`client-runtime`](../packages/client/runtime), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`package-manifest`](../packages/util/package-manifest), [`plugin-manager`](../packages/boot/plugin-manager), [`timeout`](../packages/util/timeout), [`typert-protocol`](../packages/typert/protocol), [`util-crypto`](../packages/util/crypto), [`util-text-search`](../packages/util/text-search) |
| [`client-ui-renderer`](../packages/client/ui-renderer) | `client` | [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime) |
| [`client-ui-settings`](../packages/client/ui-settings) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-runtime`](../packages/client/runtime), [`settings`](../packages/settings/settings) |
| [`client-ui-sidebar`](../packages/client/ui-sidebar) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-layout`](../packages/client/ui-layout) |
| [`client-ui-theme`](../packages/client/ui-theme) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-settings`](../packages/client/ui-settings), [`host-webserver`](../packages/host/webserver), [`settings`](../packages/settings/settings) |
| [`schedule`](../packages/schedule/schedule) | `schedule` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`brand`](../packages/util/brand), [`execution-authority`](../packages/context/execution-authority), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`resource-budget`](../packages/context/resource-budget), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`workspace`](../packages/workspace/workspace) |
| [`api-remote-desktop-controller`](../packages/api/remote-desktop-controller) | `api` | [`agent`](../packages/core/agent), [`api-gateway`](../packages/api/gateway), [`execution-authority`](../packages/context/execution-authority), [`gateway-runtime`](../packages/context/gateway-runtime), [`remote-desktop`](../packages/remote-desktop/remote-desktop), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol), [`util-values`](../packages/util/values) |
| [`api-terminal-controller`](../packages/api/terminal-controller) | `api` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`api-gateway`](../packages/api/gateway), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`client-runtime`](../packages/client/runtime), [`deque`](../packages/util/deque), [`execution-authority`](../packages/context/execution-authority), [`lazy-require`](../packages/util/lazy-require), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`terminal`](../packages/terminal/terminal), [`typert-protocol`](../packages/typert/protocol), [`util-crypto`](../packages/util/crypto), [`working-directory`](../packages/session/working-directory) |
| [`client-file-upload`](../packages/client/file-upload) | `client` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`attachment`](../packages/attachment/attachment), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`collaboration`](../packages/context/collaboration), [`commands`](../packages/interaction/commands), [`host-apiproxy`](../packages/host/apiproxy), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol), [`util-crypto`](../packages/util/crypto) |
| [`client-ui-conversation`](../packages/client/ui-conversation) | `client` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`attachment`](../packages/attachment/attachment), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-settings`](../packages/client/ui-settings), [`client-userdoc-upload`](../packages/client/userdoc-upload), [`commands`](../packages/interaction/commands), [`compaction`](../packages/compaction/compaction), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`llm-retry`](../packages/llm/llm-retry), [`permission-presets`](../packages/interaction/permission-presets), [`plan-mode`](../packages/plan/plan-mode), [`session`](../packages/core/session), [`session-stats`](../packages/session/session-stats), [`settings`](../packages/settings/settings), [`token-meter`](../packages/llm/token-meter), [`tool-executor-ptc`](../packages/core/tool-executor-ptc), [`tool-todo`](../packages/todo/tool-todo), [`tools`](../packages/core/tools), [`userdoc`](../packages/attachment/userdoc), [`util-crypto`](../packages/util/crypto), [`util-workspace-path`](../packages/util/workspace-path) |
| [`client-ui-plugin-market`](../packages/client/ui-plugin-market) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-renderer`](../packages/client/ui-renderer), [`package-manifest`](../packages/util/package-manifest), [`plugin-manager`](../packages/boot/plugin-manager), [`plugin-market`](../packages/boot/plugin-market), [`plugin-market-index`](../packages/util/plugin-market-index) |
| [`client-ui-reference`](../packages/client/ui-reference) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`file-reference`](../packages/context/file-reference), [`session-reference`](../packages/context/session-reference), [`typert-protocol`](../packages/typert/protocol) |
| [`client-ui-settings-general`](../packages/client/ui-settings-general) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-modules`](../packages/client/modules), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`settings`](../packages/settings/settings) |
| [`client-ui-settings-models`](../packages/client/ui-settings-models) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-settings`](../packages/client/ui-settings), [`credentials`](../packages/credentials/credentials), [`host-webserver`](../packages/host/webserver), [`llm`](../packages/llm/llm), [`settings`](../packages/settings/settings), [`util-text-search`](../packages/util/text-search) |
| [`client-ui-settings-plugins`](../packages/client/ui-settings-plugins) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-settings`](../packages/client/ui-settings) |
| [`client-ui-settings-unarchive-sessions`](../packages/client/ui-settings-unarchive-sessions) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-settings`](../packages/client/ui-settings) |
| [`client-ui-shortcuts`](../packages/client/ui-shortcuts) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`util-text-search`](../packages/util/text-search) |
| [`client-ui-usage-alert`](../packages/client/ui-usage-alert) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-layout`](../packages/client/ui-layout) |
| [`experimental-inspector`](../packages/experimental/inspector) | `experimental` | [`app-boot`](../packages/boot/app-boot), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`cmdline`](../packages/boot/cmdline), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`host-webserver`](../packages/host/webserver), [`resource-budget`](../packages/context/resource-budget), [`util-crypto`](../packages/util/crypto) |
| [`cordis-client-runner`](../packages/extensions/cordis-client-runner) | `extensions` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-modules`](../packages/client/modules), [`client-runtime`](../packages/client/runtime), [`client-ui-theme`](../packages/client/ui-theme) |
| [`project-questions-gateway`](../packages/interaction/project-questions-gateway) | `interaction` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`execution-authority`](../packages/context/execution-authority), [`gateway-runtime`](../packages/context/gateway-runtime), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-persistence-gateway`](../packages/session/session-persistence-gateway), [`user-questions`](../packages/interaction/user-questions) |
| [`tool-schedule`](../packages/schedule/tool-schedule) | `schedule` | [`llm`](../packages/llm/llm), [`schedule`](../packages/schedule/schedule), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools) |
| [`client-test-runtime`](../packages/test-support/client-runtime) | `test-support` | [`api-gateway`](../packages/api/gateway), [`client-connection`](../packages/client/connection), [`client-modules`](../packages/client/modules), [`client-runtime`](../packages/client/runtime), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-slots`](../packages/client/ui-slots), [`client-web`](../packages/client/web), [`host-apiproxy`](../packages/host/apiproxy), [`remote-mock`](../packages/test-support/remote-mock), [`typert-protocol`](../packages/typert/protocol) |
| [`client-ui-brand-official`](../packages/client/ui-brand-official) | `client` | [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-sidebar`](../packages/client/ui-sidebar) |
| [`client-ui-commands`](../packages/client/ui-commands) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`commands`](../packages/interaction/commands), [`util-text-search`](../packages/util/text-search) |
| [`client-ui-compaction-threshold`](../packages/client/ui-compaction-threshold) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`compaction-threshold`](../packages/compaction/compaction-threshold) |
| [`client-ui-goal`](../packages/client/ui-goal) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`commands`](../packages/interaction/commands), [`goal`](../packages/goal/goal), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`client-ui-jobs`](../packages/client/ui-jobs) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`session`](../packages/core/session) |
| [`client-ui-open-in-app`](../packages/client/ui-open-in-app) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer) |
| [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right) | `client` | [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`session`](../packages/core/session), [`util-crypto`](../packages/util/crypto) |
| [`client-ui-tool`](../packages/client/ui-tool) | `client` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`attachment`](../packages/attachment/attachment), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`host-apiproxy`](../packages/host/apiproxy), [`llm`](../packages/llm/llm), [`spill-policy`](../packages/spill/spill-policy), [`tool-executor-ptc`](../packages/core/tool-executor-ptc), [`tools`](../packages/core/tools), [`user-questions`](../packages/interaction/user-questions) |
| [`client-ui-trajectory`](../packages/client/ui-trajectory) | `client` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`tool-executor-ptc`](../packages/core/tool-executor-ptc), [`tools`](../packages/core/tools) |
| [`client-ui-workflow-run`](../packages/client/ui-workflow-run) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`session`](../packages/core/session), [`tool-workflow`](../packages/workflow/tool-workflow), [`workflow`](../packages/workflow/workflow) |
| [`client-ui-workspace`](../packages/client/ui-workspace) | `client` | [`agent`](../packages/core/agent), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`jobs`](../packages/jobs/jobs), [`schedule`](../packages/schedule/schedule), [`subagent`](../packages/subagent/subagent), [`util-text-search`](../packages/util/text-search), [`util-values`](../packages/util/values), [`workspace`](../packages/workspace/workspace) |
| [`experimental-client-ui-agent-team`](../packages/experimental/client-ui-agent-team) | `experimental` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer), [`experimental-agent-team`](../packages/experimental/agent-team), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-client-ui-claude-code-mods`](../packages/experimental/client-ui-claude-code-mods) | `experimental` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer), [`experimental-claude-code-mods`](../packages/experimental/claude-code-mods), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-client-ui-cot-translation`](../packages/experimental/client-ui-cot-translation) | `experimental` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`experimental-translator`](../packages/experimental/translator), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`typert-protocol`](../packages/typert/protocol), [`util-values`](../packages/util/values) |
| [`experimental-client-ui-read-aloud`](../packages/experimental/client-ui-read-aloud) | `experimental` | [`api-gateway`](../packages/api/gateway), [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-renderer`](../packages/client/ui-renderer), [`experimental-read-aloud`](../packages/experimental/read-aloud), [`experimental-text-to-speech`](../packages/experimental/text-to-speech), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-client-ui-slot-inspector`](../packages/experimental/client-ui-slot-inspector) | `experimental` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`experimental-inspector`](../packages/experimental/inspector) |
| [`experimental-client-ui-voice-input`](../packages/experimental/client-ui-voice-input) | `experimental` | [`api-gateway`](../packages/api/gateway), [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-renderer`](../packages/client/ui-renderer), [`experimental-api-speech-to-text`](../packages/experimental/api-speech-to-text), [`experimental-speech-to-text`](../packages/experimental/speech-to-text), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`session-log-export`](../packages/session-query/session-log-export) | `session-query` | [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-commands`](../packages/client/ui-commands), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-workspace`](../packages/client/ui-workspace), [`commands`](../packages/interaction/commands) |
| [`client-ui-agent-preset`](../packages/client/ui-agent-preset) | `client` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-workspace`](../packages/client/ui-workspace) |
| [`client-ui-attachment`](../packages/client/ui-attachment) | `client` | [`attachment`](../packages/attachment/attachment), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-trajectory`](../packages/client/ui-trajectory) |
| [`client-ui-collaboration`](../packages/client/ui-collaboration) | `client` | [`atomic-write`](../packages/util/atomic-write), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`client-ui-workspace`](../packages/client/ui-workspace), [`host-webserver`](../packages/host/webserver) |
| [`client-ui-deliverables`](../packages/client/ui-deliverables) | `client` | [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-tool`](../packages/client/ui-tool), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tool-present`](../packages/deliverables/tool-present), [`workspace-changes`](../packages/deliverables/workspace-changes) |
| [`client-ui-directory-picker-browse`](../packages/client/ui-directory-picker-browse) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-workspace`](../packages/client/ui-workspace) |
| [`client-ui-directory-picker-native`](../packages/client/ui-directory-picker-native) | `client` | [`client-runtime`](../packages/client/runtime), [`client-ui-workspace`](../packages/client/ui-workspace) |
| [`client-ui-image-generation`](../packages/client/ui-image-generation) | `client` | [`api-remotes`](../packages/api/remotes), [`attachment`](../packages/attachment/attachment), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-settings-models`](../packages/client/ui-settings-models), [`client-ui-tool`](../packages/client/ui-tool), [`image-generation`](../packages/image/image-generation) |
| [`client-ui-memory`](../packages/client/ui-memory) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-workspace`](../packages/client/ui-workspace), [`memory`](../packages/memory/memory), [`session`](../packages/core/session) |
| [`client-ui-model-selection`](../packages/client/ui-model-selection) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-commands`](../packages/client/ui-commands), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`util-text-search`](../packages/util/text-search) |
| [`client-ui-permission-presets`](../packages/client/ui-permission-presets) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-commands`](../packages/client/ui-commands), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`permission-presets`](../packages/interaction/permission-presets) |
| [`client-ui-project-activity`](../packages/client/ui-project-activity) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`session`](../packages/core/session) |
| [`client-ui-remote-desktop`](../packages/client/ui-remote-desktop) | `client` | [`api-remote-desktop-controller`](../packages/api/remote-desktop-controller), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`client-ui-schedule`](../packages/client/ui-schedule) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-tool`](../packages/client/ui-tool), [`client-ui-workspace`](../packages/client/ui-workspace), [`schedule`](../packages/schedule/schedule), [`session`](../packages/core/session), [`util-text-search`](../packages/util/text-search), [`util-values`](../packages/util/values) |
| [`client-ui-sidebar-browser`](../packages/client/ui-sidebar-browser) | `client` | [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`session`](../packages/core/session) |
| [`client-ui-sidebar-files`](../packages/client/ui-sidebar-files) | `client` | [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`session`](../packages/core/session), [`util-workspace-path`](../packages/util/workspace-path) |
| [`client-ui-sidebar-terminal`](../packages/client/ui-sidebar-terminal) | `client` | [`api-remotes`](../packages/api/remotes), [`api-terminal-controller`](../packages/api/terminal-controller), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-theme`](../packages/client/ui-theme), [`session`](../packages/core/session) |
| [`client-ui-skill`](../packages/client/ui-skill) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-tool`](../packages/client/ui-tool), [`util-text-search`](../packages/util/text-search) |
| [`client-ui-subagent`](../packages/client/ui-subagent) | `client` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`subagent`](../packages/subagent/subagent), [`token-meter`](../packages/llm/token-meter) |
| [`client-ui-thread-messaging`](../packages/client/ui-thread-messaging) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-workspace`](../packages/client/ui-workspace), [`thread-messaging`](../packages/session/thread-messaging) |
| [`client-ui-user-questions`](../packages/client/ui-user-questions) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-tool`](../packages/client/ui-tool), [`host-apiproxy`](../packages/host/apiproxy), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`user-questions`](../packages/interaction/user-questions) |
| [`client-ui-workbench`](../packages/client/ui-workbench) | `client` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-workspace`](../packages/client/ui-workspace), [`file-reference`](../packages/context/file-reference), [`host-webserver`](../packages/host/webserver) |
| [`experimental-client-ui-forge`](../packages/experimental/client-ui-forge) | `experimental` | [`api-remotes`](../packages/api/remotes), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-workspace`](../packages/client/ui-workspace), [`experimental-forge`](../packages/experimental/forge), [`experimental-forge-session`](../packages/experimental/forge-session), [`experimental-worktree`](../packages/experimental/worktree), [`fs`](../packages/fs/fs), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain), [`timeout`](../packages/util/timeout), [`typert-protocol`](../packages/typert/protocol), [`util-values`](../packages/util/values), [`util-workspace-path`](../packages/util/workspace-path) |
| [`experimental-session-auto-resume`](../packages/experimental/session-auto-resume) | `experimental` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`api-gateway`](../packages/api/gateway), [`api-remote-access`](../packages/api/remote-access), [`api-remotes`](../packages/api/remotes), [`brand`](../packages/util/brand), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-workspace`](../packages/client/ui-workspace), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain), [`typert-protocol`](../packages/typert/protocol), [`workspace`](../packages/workspace/workspace) |
| [`experimental-session-inspector`](../packages/experimental/session-inspector) | `experimental` | [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`experimental-timeline`](../packages/experimental/timeline) | `experimental` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-commands`](../packages/client/ui-commands), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-tool`](../packages/client/ui-tool), [`collaboration`](../packages/context/collaboration), [`execution-authority`](../packages/context/execution-authority), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`tools`](../packages/core/tools), [`util-crypto`](../packages/util/crypto), [`workspace`](../packages/workspace/workspace) |
| [`client-ui-cordis`](../packages/extensions/ui-cordis) | `extensions` | [`api-remotes`](../packages/api/remotes), [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-input-trigger`](../packages/client/ui-input-trigger), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`client-ui-tool`](../packages/client/ui-tool), [`cordis-client-runner`](../packages/extensions/cordis-client-runner) |
| [`client-ui-documents`](../packages/client/ui-documents) | `client` | [`client-connection`](../packages/client/connection), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-layout`](../packages/client/ui-layout), [`client-ui-sidebar`](../packages/client/ui-sidebar), [`client-ui-workbench`](../packages/client/ui-workbench), [`client-userdoc-upload`](../packages/client/userdoc-upload), [`userdoc`](../packages/attachment/userdoc) |
| [`client-ui-plan`](../packages/client/ui-plan) | `client` | [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right), [`client-ui-user-questions`](../packages/client/ui-user-questions), [`llm`](../packages/llm/llm), [`plan-mode`](../packages/plan/plan-mode), [`session`](../packages/core/session), [`tool-executor-ptc`](../packages/core/tool-executor-ptc), [`tools`](../packages/core/tools), [`util-crypto`](../packages/util/crypto) |
| [`client-ui-settings-plugin-inventory`](../packages/client/ui-settings-plugin-inventory) | `client` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-modules`](../packages/client/modules), [`client-runtime`](../packages/client/runtime), [`client-ui-agent-preset`](../packages/client/ui-agent-preset), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-settings`](../packages/client/ui-settings), [`package-manifest`](../packages/util/package-manifest) |
| [`experimental-client-ui-sidechat`](../packages/experimental/client-ui-sidechat) | `experimental` | [`agent`](../packages/core/agent), [`api-remotes`](../packages/api/remotes), [`client-locale`](../packages/client/locale), [`client-runtime`](../packages/client/runtime), [`client-shortcuts`](../packages/client/shortcuts), [`client-ui-commands`](../packages/client/ui-commands), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-subagent`](../packages/client/ui-subagent), [`client-ui-workspace`](../packages/client/ui-workspace), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`host-directory-picker-auto`](../packages/host/directory-picker-auto) | `host` | [`client-connection`](../packages/client/connection), [`client-ui-directory-picker-browse`](../packages/client/ui-directory-picker-browse), [`client-ui-directory-picker-native`](../packages/client/ui-directory-picker-native), [`host-directory-picker-browse`](../packages/host/directory-picker-browse), [`host-directory-picker-native`](../packages/host/directory-picker-native), [`host-webserver`](../packages/host/webserver) |
<!-- END GENERATED module-graph:packages -->
