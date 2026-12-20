use super::*;

fn data_dir() -> PathBuf {
    std::env::temp_dir().join(format!("loom-pi-provider-{}", uuid::Uuid::new_v4()))
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn saved_params(api_key: Option<&str>, key_revision: i64) -> SaveParams {
    saved_params_with_api(DEFAULT_API, api_key, key_revision)
}

fn saved_params_with_api(api: &str, api_key: Option<&str>, key_revision: i64) -> SaveParams {
    SaveParams {
        base_url: "https://gateway.example/v1".into(),
        model_id: "oct-model".into(),
        api: Some(api.to_owned()),
        api_key: api_key.map(str::to_owned),
        reasoning: None,
        key_revision,
        ..SaveParams::default()
    }
}

fn saved_params_without_api(api_key: Option<&str>, key_revision: i64) -> SaveParams {
    SaveParams {
        base_url: "https://gateway.example/v1".into(),
        model_id: "oct-model".into(),
        api: None,
        api_key: api_key.map(str::to_owned),
        reasoning: None,
        key_revision,
        ..SaveParams::default()
    }
}

#[test]
fn a_foreign_key_name_never_calls_the_environment_lookup() {
    const FOREIGN_ENV: &str = "PI_SETTINGS_FOREIGN_ENV_TEST";
    // The lookup is injected, so the assertion never depends on the real process
    // environment and no test mutates process-wide state.
    let mut lookups = 0;
    let key = process_environment_key_with(FOREIGN_ENV, |_| {
        lookups += 1;
        Ok("sk-foreign-process-secret-9876".to_owned())
    });
    assert_eq!(key, None);
    assert_eq!(
        lookups, 0,
        "a foreign key name must not read the environment"
    );
    // The same holds for every other name, including the empty and near-miss forms.
    for foreign in ["", "oct_api_key", "OCT_API_KEY_2", "PI_SETTINGS_OTHER"] {
        let mut lookups = 0;
        let key = process_environment_key_with(foreign, |_| {
            lookups += 1;
            Ok("sk-foreign-process-secret-9876".to_owned())
        });
        assert_eq!(key, None, "{foreign}");
        assert_eq!(lookups, 0, "{foreign}");
    }
}

#[test]
fn the_product_key_name_reads_the_environment_and_ignores_blank_values() {
    // The product-owned name is the only one forwarded to the lookup, unchanged.
    let mut seen: Option<String> = None;
    let key = process_environment_key_with(API_KEY_ENV, |name| {
        seen = Some(name.to_owned());
        Ok("sk-oct-4321".to_owned())
    });
    assert_eq!(key.as_deref(), Some("sk-oct-4321"));
    assert_eq!(seen.as_deref(), Some(API_KEY_ENV));

    // A blank or empty variable is not a configured key.
    for blank in ["", "   ", "\t", " \n\r "] {
        let key = process_environment_key_with(API_KEY_ENV, |_| Ok(blank.to_owned()));
        assert_eq!(key, None, "{blank:?}");
    }
    // An unset variable is not a configured key either.
    let key = process_environment_key_with(API_KEY_ENV, |_| Err(std::env::VarError::NotPresent));
    assert!(key.is_none());
}

#[test]
fn a_foreign_key_name_is_answered_from_the_shared_environment_alone() {
    const FOREIGN_ENV: &str = "PI_SETTINGS_FOREIGN_ENV_TEST";
    let data = data_dir();
    let database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        &format!(
            r#"{{"providers":{{"loom":{{"baseUrl":"https://gateway.example/v1","apiKey":"${FOREIGN_ENV}","models":[{{"id":"oct-model"}}]}}}}}}"#
        ),
    );
    write(
        &home.join(SETTINGS_FILE),
        r#"{"defaultProvider":"loom","defaultModel":"oct-model"}"#,
    );

    // Only the product-owned name may be read from the process environment, so a foreign
    // reference is answered from the encrypted shared environment alone: no key, no suffix.
    let snapshot = get(database.connection(), &data).unwrap();
    assert_eq!(snapshot["apiKeyEnv"], FOREIGN_ENV);
    assert_eq!(snapshot["keyConfigured"], false);
    assert_eq!(snapshot["keyLast4"], Value::Null);
    assert!(!snapshot.to_string().contains("9876"));
}

#[test]
fn only_environment_references_are_accepted_as_api_keys() {
    for accepted in ["$OCT_API_KEY", "$_A1"] {
        assert!(env_reference(accepted).is_some(), "{accepted}");
    }
    for rejected in [
        "sk-live-plaintext",
        "OCT_API_KEY",
        "$oct_api_key",
        "$",
        "$1KEY",
        "${OCT_API_KEY}",
        "$OCT-API-KEY",
    ] {
        assert!(env_reference(rejected).is_none(), "{rejected}");
    }
}

#[test]
fn path_escapes_out_of_the_runtime_home_are_rejected() {
    let data = data_dir();
    let home = runtime_home(&data);
    // The product exports exactly this directory as PI_CODING_AGENT_DIR.
    assert_eq!(home, data.join("runtime-home").join("pi"));
    let path = confined_file(&home, MODELS_FILE).unwrap();
    assert_eq!(path, home.join("models.json"));
    assert_eq!(path.parent(), Some(home.as_path()));
    assert!(path.starts_with(&data));
    for escape in [
        "../models.json",
        "../../settings.json",
        "nested/models.json",
        "..",
        "/models.json",
    ] {
        assert!(confined_file(&home, escape).is_err(), "{escape}");
    }
    assert!(confined_file(Path::new("relative"), MODELS_FILE).is_err());
    assert!(
        confined_file(
            &data.join("runtime-home").join("..").join("pi"),
            MODELS_FILE
        )
        .is_err()
    );
    // Only the product home is ever addressed, never the data root itself.
    assert_ne!(
        confined_file(&home, MODELS_FILE).unwrap(),
        data.join(MODELS_FILE)
    );
}

#[test]
fn a_valid_reference_roundtrip_redacts_the_key_and_preserves_other_configuration() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        r#"{"theme":"dark","providers":{"other":{"baseUrl":"https://other.example","models":[]}}}"#,
    );
    write(&home.join(SETTINGS_FILE), r#"{"theme":"light"}"#);

    let saved = save(
        &mut database,
        &data,
        saved_params(Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(saved["providerId"], "loom");
    assert_eq!(saved["baseUrl"], "https://gateway.example/v1");
    assert_eq!(saved["api"], "openai-completions");
    assert_eq!(saved["modelIds"], json!(["oct-model"]));
    assert_eq!(saved["modelId"], "oct-model");
    assert_eq!(saved["apiKeyEnv"], "OCT_API_KEY");
    assert_eq!(saved["keyConfigured"], true);
    assert_eq!(saved["keyLast4"], "1234");
    assert_eq!(saved["keyRevision"], 1);
    // The response carries no key, and neither does anything written to disk.
    assert!(saved.get("apiKey").is_none());
    assert!(!saved.to_string().contains("sk-live-secret-1234"));
    let models = std::fs::read_to_string(home.join(MODELS_FILE)).unwrap();
    let settings = std::fs::read_to_string(home.join(SETTINGS_FILE)).unwrap();
    for written in [&models, &settings] {
        assert!(!written.contains("sk-live-secret-1234"));
    }
    let models: Value = serde_json::from_str(&models).unwrap();
    let settings: Value = serde_json::from_str(&settings).unwrap();
    assert_eq!(models["providers"]["loom"]["apiKey"], "$OCT_API_KEY");
    assert_eq!(models["providers"]["loom"]["name"], "LOOM");
    assert_eq!(
        models["providers"]["loom"]["baseUrl"],
        "https://gateway.example/v1"
    );
    assert_eq!(models["providers"]["loom"]["models"][0]["id"], "oct-model");
    // Only the single owned section and the two default keys move.
    assert_eq!(models["theme"], "dark");
    assert_eq!(
        models["providers"]["other"]["baseUrl"],
        "https://other.example"
    );
    assert_eq!(settings["theme"], "light");
    assert_eq!(settings["defaultProvider"], "loom");
    assert_eq!(settings["defaultModel"], "oct-model");

    // The value lives in the existing encrypted shared runtime environment.
    let stored = common::current(database.connection(), AdapterKind::Pi).unwrap();
    assert_eq!(stored[API_KEY_ENV], "sk-live-secret-1234");
    let ciphertext: Vec<u8> = database
        .connection()
        .query_row(
            "SELECT ciphertext FROM runtime_common_environment",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!String::from_utf8_lossy(&ciphertext).contains("sk-live-secret-1234"));

    // Reloading reports the stored key as configured and never returns it.
    let reloaded = get(database.connection(), &data).unwrap();
    assert_eq!(reloaded["keyConfigured"], true);
    assert_eq!(reloaded["keyLast4"], "1234");
    assert!(!reloaded.to_string().contains("sk-live-secret-1234"));
    // A second save without a key keeps the stored revision and the stored value.
    let kept = save(&mut database, &data, saved_params(None, 1)).unwrap();
    assert_eq!(kept["keyRevision"], 1);
    assert_eq!(kept["keyLast4"], "1234");
    // A stale revision cannot overwrite a key another edit already stored.
    let stale = save(
        &mut database,
        &data,
        saved_params(Some("sk-live-secret-9999"), 0),
    );
    assert!(stale.is_err());
    assert_eq!(
        common::current(database.connection(), AdapterKind::Pi).unwrap()[API_KEY_ENV],
        "sk-live-secret-1234"
    );
}

#[test]
fn advanced_limits_round_trip_without_replacing_other_native_settings() {
    let data = data_dir();
    let mut db = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"headers":{"x-test":"ok"},"models":[{"id":"sibling"},{"id":"oct-model","input":["text","image"]}]}}}"#,
    );
    write(
        &home.join(SETTINGS_FILE),
        r#"{"theme":"dark","compaction":{"custom":42}}"#,
    );
    let edits: SaveParams = serde_json::from_value(json!({
        "baseUrl": "https://gateway.example/v1", "modelId": "oct-model", "keyRevision": 0,
        "contextWindow": 1_000_000, "maxTokens": 65_536, "compactionEnabled": false,
        "compactionReserveTokens": 32_768, "compactionKeepRecentTokens": 24_000,
    }))
    .unwrap();
    let saved = save(&mut db, &data, edits).unwrap();
    assert_eq!(saved, get(db.connection(), &data).unwrap());
    assert_eq!(saved["contextWindow"], 1_000_000);
    assert_eq!(saved["maxTokens"], 65_536);
    assert_eq!(saved["compactionEnabled"], false);
    assert_eq!(saved["compactionReserveTokens"], 32_768);
    assert_eq!(saved["compactionKeepRecentTokens"], 24_000);
    assert_eq!(save(&mut db, &data, saved_params(None, 0)).unwrap(), saved);
    let mut partial = saved_params(None, 0);
    partial.max_tokens = Some(50_000);
    save(&mut db, &data, partial).unwrap();
    let models = read_json(&home.join(MODELS_FILE), MODELS_LABEL).unwrap();
    let provider = &models["providers"][PROVIDER_ID];
    assert_eq!(provider["headers"]["x-test"], "ok");
    assert_eq!(provider["models"][0], json!({"id": "sibling"}));
    let selected = &provider["models"][1];
    assert_eq!(selected["input"], json!(["text", "image"]));
    assert_eq!(selected["contextWindow"], 1_000_000);
    assert_eq!(selected["maxTokens"], 50_000);
    let settings = read_json(&home.join(SETTINGS_FILE), SETTINGS_LABEL).unwrap();
    assert_eq!(settings["theme"], "dark");
    assert_eq!(
        settings["compaction"],
        json!({"custom":42, "enabled":false, "reserveTokens":32768, "keepRecentTokens":24000})
    );
    assert!(dsh_patch_file(&data).unwrap().is_file());
}

#[test]
fn token_limits_accept_exact_bounds_and_cap_only_inherited_values() {
    let data = data_dir();
    let mut db = crate::test_support::fresh_schema_database_fast_at(&data);
    write(
        &runtime_home(&data).join(MODELS_FILE),
        r#"{"providers":{"loom":{"models":[{"id":"glm-5.3"}]}}}"#,
    );
    let mut edits = saved_params(None, 0);
    edits.model_id = DEFAULT_MODEL_ID.into();
    let defaults = save(&mut db, &data, edits).unwrap();
    // Only the startup migration, not a manual selection, may retire a sibling.
    assert_eq!(defaults["modelIds"], json!(["glm-5.3", DEFAULT_MODEL_ID]));
    assert_eq!(defaults["contextWindow"], 1_000_000);
    assert_eq!(defaults["maxTokens"], 65_536);
    assert_eq!(defaults["compactionEnabled"], true);
    assert_eq!(defaults["compactionReserveTokens"], 16_384);
    assert_eq!(defaults["compactionKeepRecentTokens"], 20_000);

    let mut small = saved_params(None, 0);
    small.context_window = Some(4_096);
    let saved = save(&mut db, &data, small).unwrap();
    assert_eq!(saved["maxTokens"], 4_096);
    assert_eq!(saved["compactionReserveTokens"], 2_048);
    assert_eq!(saved["compactionKeepRecentTokens"], 2_048);

    for (window, output, limit) in [(4_097, 256, 1_024), (2_000_000, 2_000_000, 1_000_000)] {
        let mut edits = saved_params(None, 0);
        edits.context_window = Some(window);
        edits.max_tokens = Some(output);
        edits.compaction_reserve_tokens = Some(limit);
        edits.compaction_keep_recent_tokens = Some(limit);
        let saved = save(&mut db, &data, edits).unwrap();
        assert_eq!(saved["contextWindow"], window);
        assert_eq!(saved["maxTokens"], output);
        assert_eq!(saved["compactionReserveTokens"], limit);
        assert_eq!(saved["compactionKeepRecentTokens"], limit);
    }
}

#[test]
fn invalid_token_limits_are_rejected_before_the_key_or_files_change() {
    let data = data_dir();
    let mut db = crate::test_support::fresh_schema_database_fast_at(&data);
    for (field, value) in [
        ("contextWindow", 4_095),
        ("contextWindow", 2_000_001),
        ("maxTokens", 255),
        ("maxTokens", 4_098),
        ("compactionReserveTokens", 1_023),
        ("compactionReserveTokens", 2_049),
        ("compactionKeepRecentTokens", 1_023),
        ("compactionKeepRecentTokens", 2_049),
    ] {
        let mut request = json!({
            "baseUrl": "https://gateway.example/v1", "modelId": "oct-model", "keyRevision": 0,
            "apiKey": "fixture-key", "contextWindow": 4_097, "compactionEnabled": false,
        });
        request[field] = json!(value);
        let edits = serde_json::from_value(request).unwrap();
        assert!(save(&mut db, &data, edits).is_err(), "{field}={value}");
    }
    assert!(
        common::current(db.connection(), AdapterKind::Pi)
            .unwrap()
            .is_empty()
    );
    assert!(!runtime_home(&data).join(MODELS_FILE).exists());
    assert!(!runtime_home(&data).join(SETTINGS_FILE).exists());
    assert!(!dsh_patch_file(&data).unwrap().exists());
}

#[test]
fn model_ids_suggest_reasoning_only_for_known_reasoning_families() {
    for (model_id, expected) in [
        ("deepseek-chat", true),
        ("deepseek-r1", true),
        ("o3-mini", true),
        ("gpt-5", true),
        ("claude-sonnet-4", true),
        ("qwen3-32b", true),
        ("gpt-4o-mini", false),
        ("llama-3.1-8b", false),
        ("glm-4", false),
        ("O3-mini", true),
        ("deepseek-v4.1-flash", true),
    ] {
        assert_eq!(
            model_id_suggests_reasoning(model_id),
            expected,
            "{model_id}"
        );
    }
}

#[test]
fn a_new_reasoning_model_is_written_with_a_suggested_reasoning_flag() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let mut params = saved_params(None, 0);
    params.model_id = "deepseek-chat".into();
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], true);
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        models["providers"][PROVIDER_ID]["models"][0]["reasoning"],
        true
    );
    assert_eq!(
        get(database.connection(), &data).unwrap()["reasoning"],
        true
    );
}

#[test]
fn an_explicit_reasoning_choice_overrides_the_model_id_suggestion() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let mut params = saved_params(None, 0);
    params.model_id = "deepseek-chat".into();
    params.reasoning = Some(false);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], false);
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        models["providers"][PROVIDER_ID]["models"][0]["reasoning"],
        false
    );
    // An already stored model follows the form's current choice on a later save.
    let mut params = saved_params(None, 0);
    params.model_id = "deepseek-chat".into();
    params.reasoning = Some(true);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], true);
}

#[test]
fn a6_f21_0() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let mut params = saved_params(None, 0);
    params.model_id = "deepseek-reasoner".into();
    params.reasoning = Some(false);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], false);
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        models["providers"][PROVIDER_ID]["models"][0]["reasoning"],
        false
    );
    // An already stored model follows the form's current choice on a later save.
    let mut params = saved_params(None, 0);
    params.model_id = "deepseek-reasoner".into();
    params.reasoning = Some(true);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], true);
}

#[test]
fn a6_f21_2() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let mut params = saved_params(None, 0);
    params.model_id = "fixture-v1".into();
    params.reasoning = Some(false);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], false);
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        models["providers"][PROVIDER_ID]["models"][0]["reasoning"],
        false
    );
    // An already stored model follows the form's current choice on a later save.
    let mut params = saved_params(None, 0);
    params.model_id = "fixture-v1".into();
    params.reasoning = Some(true);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], true);
}

#[test]
fn a6_f21_1() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let mut params = saved_params(None, 0);
    params.model_id = "custom-chat".into();
    params.reasoning = Some(false);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], false);
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        models["providers"][PROVIDER_ID]["models"][0]["reasoning"],
        false
    );
    // An already stored model follows the form's current choice on a later save.
    let mut params = saved_params(None, 0);
    params.model_id = "custom-chat".into();
    params.reasoning = Some(true);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["reasoning"], true);
}

#[test]
fn a_save_request_without_reasoning_still_deserializes() {
    let params: SaveParams = serde_json::from_value(json!({
        "baseUrl": "https://gateway.example/v1",
        "modelId": "custom-model",
        "keyRevision": 0,
    }))
    .unwrap();
    assert_eq!(params.reasoning, None);
    assert_eq!(params.api, None);
    assert_eq!(params.api_key, None);
}

#[test]
fn a_stored_model_without_reasoning_is_neither_reinterpreted_nor_rewritten() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let models_path = runtime_home(&data).join(MODELS_FILE);
    write(
        &models_path,
        r#"{"providers":{"loom":{"name":"LOOM","baseUrl":"https://gateway.example/v1","api":"openai-completions","models":[{"id":"oct-model"}]}}}"#,
    );
    // A persisted model without the field reports nothing; it is not guessed from its ID.
    assert!(
        get(database.connection(), &data)
            .unwrap()
            .get("reasoning")
            .is_none()
    );
    // A save that does not carry an explicit choice preserves the stored shape.
    save(&mut database, &data, saved_params(None, 0)).unwrap();
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(&models_path).unwrap()).unwrap();
    assert!(
        models["providers"][PROVIDER_ID]["models"][0]
            .get("reasoning")
            .is_none()
    );
}

#[test]
fn the_supported_protocols_are_the_pi_0851_known_api_strings() {
    // `@earendil-works/pi-ai` 0.85.1 `dist/types.d.ts:15` spells these five wire protocols.
    assert_eq!(
        SUPPORTED_APIS,
        [
            "openai-completions",
            "openai-responses",
            "openai-codex-responses",
            "anthropic-messages",
            "google-generative-ai",
        ]
    );
}

#[test]
fn all_five_pi_protocols_are_written_and_echoed() {
    for api in SUPPORTED_APIS {
        let data = data_dir();
        let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
        let saved = save(&mut database, &data, saved_params_with_api(api, None, 0)).unwrap();
        assert_eq!(saved["api"], api, "{api}");
        let models: Value = serde_json::from_str(
            &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
        )
        .unwrap();
        assert_eq!(models["providers"][PROVIDER_ID]["api"], api, "{api}");
        // Each protocol keeps Pi's own model fields; this form does not invent a reasoning map.
        assert_eq!(
            models["providers"][PROVIDER_ID]["models"][0]["reasoning"], false,
            "{api}"
        );
        let reloaded = get(database.connection(), &data).unwrap();
        assert_eq!(reloaded["api"], api, "{api}");
    }
}

#[test]
fn saving_a_different_protocol_replaces_the_previous_api() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    save(&mut database, &data, saved_params(None, 0)).unwrap();
    let saved = save(
        &mut database,
        &data,
        saved_params_with_api("anthropic-messages", None, 0),
    )
    .unwrap();
    assert_eq!(saved["api"], "anthropic-messages");
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(
        models["providers"][PROVIDER_ID]["api"],
        "anthropic-messages"
    );
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "anthropic-messages"
    );
}

#[test]
fn a_non_chat_protocol_leaves_the_dsh_patch_and_its_credential_untouched() {
    for api in [
        "openai-responses",
        "openai-codex-responses",
        "anthropic-messages",
        "google-generative-ai",
    ] {
        let data = data_dir();
        let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
        let patch_path = dsh_patch_file(&data).unwrap();
        let original = "- id: llm-pi-ai\n  config:\n    providers:\n      relay:\n        api: openai-completions\n        baseURL: https://old.example/v1\n        apiKeyEnv: OCT_API_KEY\n        models:\n          - id: old-model\n- id: acp\n  config:\n    provider: relay\n    model: old-model\n";
        write(&patch_path, original);
        set_common(
            &mut database,
            AdapterKind::DeepseekHarness,
            0,
            json!({"DSH_KEEP": "keep"}),
        );
        let secret = format!("sk-synthetic-{}", uuid::Uuid::new_v4());

        let saved = save(
            &mut database,
            &data,
            saved_params_with_api(api, Some(&secret), 0),
        )
        .unwrap();
        assert_eq!(saved["api"], api, "{api}");
        let models: Value = serde_json::from_str(
            &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
        )
        .unwrap();
        assert_eq!(models["providers"][PROVIDER_ID]["api"], api, "{api}");

        // The DSH relay is fixed to openai-completions, so its file is byte-identical.
        assert_eq!(
            std::fs::read_to_string(&patch_path).unwrap(),
            original,
            "{api}"
        );
        // DSH's shared environment keeps its own value, revision and no Pi key.
        let dsh = common::current(database.connection(), AdapterKind::DeepseekHarness).unwrap();
        assert_eq!(dsh["DSH_KEEP"], "keep", "{api}");
        assert!(!dsh.contains_key(API_KEY_ENV), "{api}");
        assert_eq!(
            common::get(database.connection(), AdapterKind::DeepseekHarness).unwrap()["revision"],
            1,
            "{api}"
        );
        // Pi still owns the key the selected protocol uses.
        assert_eq!(
            common::current(database.connection(), AdapterKind::Pi).unwrap()[API_KEY_ENV],
            secret,
            "{api}"
        );
        assert_eq!(saved["keyConfigured"], true, "{api}");
    }
}

#[test]
fn a_non_chat_protocol_never_creates_a_dsh_patch_or_directory() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    save(
        &mut database,
        &data,
        saved_params_with_api("anthropic-messages", Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert!(!dsh_patch_file(&data).unwrap().exists());
    assert!(!dsh_home(&data).join("profiles").exists());
    assert!(
        common::current(database.connection(), AdapterKind::DeepseekHarness)
            .unwrap()
            .is_empty()
    );
    assert!(runtime_home(&data).join(MODELS_FILE).exists());
}

#[test]
fn the_default_protocol_still_owns_the_dsh_patch_and_credential() {
    // The old callers kept working: openai-completions writes both DSH entries and both keys.
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let params: SaveParams = serde_json::from_value(json!({
        "baseUrl": "https://gateway.example/v1",
        "modelId": "oct-model",
        "api": DEFAULT_API,
        "apiKey": "sk-live-secret-1234",
        "keyRevision": 0,
    }))
    .unwrap();
    save(&mut database, &data, params).unwrap();
    let written = std::fs::read_to_string(dsh_patch_file(&data).unwrap()).unwrap();
    let document: serde_yaml::Value = serde_yaml::from_str(&written).unwrap();
    let entries = document.as_sequence().unwrap();
    let llm = patch_entry(entries, DSH_MODEL_PLUGIN_ID).unwrap();
    let providers = yaml_field(yaml_field(llm, "config").unwrap(), "providers").unwrap();
    assert_eq!(
        yaml_text(yaml_field(providers, DSH_PROVIDER_ID).unwrap(), "api"),
        Some("openai-completions")
    );
    assert_eq!(
        common::current(database.connection(), AdapterKind::DeepseekHarness).unwrap()[API_KEY_ENV],
        "sk-live-secret-1234"
    );
}

#[test]
fn saving_clears_a_stale_model_level_api_override() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"name":"MINE","baseUrl":"https://old.example/v1","apiKey":"$OCT_API_KEY","api":"openai-completions","models":[{"id":"oct-model","api":"anthropic-messages","contextWindow":200000,"maxTokens":64000}]}}}"#,
    );
    // Pi prefers the model-level `api`, and so does the echo this form starts from.
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "anthropic-messages"
    );

    let saved = save(
        &mut database,
        &data,
        saved_params_with_api("openai-responses", Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(saved["api"], "openai-responses");
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(MODELS_FILE)).unwrap()).unwrap();
    let section = &models["providers"][PROVIDER_ID];
    assert_eq!(section["api"], "openai-responses");
    assert!(
        section["models"][0].get("api").is_none(),
        "the model-level override must be cleared: {}",
        section["models"][0]
    );
    // Everything else on that model entry is still the user's own numbers.
    assert_eq!(section["models"][0]["contextWindow"], 200000);
    assert_eq!(section["models"][0]["maxTokens"], 64000);
    assert_eq!(section["name"], "MINE");
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "openai-responses"
    );
}

#[test]
fn a_stored_protocol_outside_the_list_is_kept_only_when_it_is_echoed_back() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"baseUrl":"https://old.example/v1","apiKey":"$OCT_API_KEY","api":"google-vertex","models":[{"id":"oct-model"}]}}}"#,
    );
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "google-vertex"
    );
    // The selector shows that value as it is; a Key-only save sends it back unchanged.
    let saved = save(
        &mut database,
        &data,
        saved_params_with_api("google-vertex", Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(saved["api"], "google-vertex");
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(MODELS_FILE)).unwrap()).unwrap();
    assert_eq!(models["providers"][PROVIDER_ID]["api"], "google-vertex");
    // It is not a chat protocol, so DSH stays untouched.
    assert!(!dsh_patch_file(&data).unwrap().exists());
    assert!(
        common::current(database.connection(), AdapterKind::DeepseekHarness)
            .unwrap()
            .is_empty()
    );
    // A different value outside the list is still refused, before anything is written.
    let error = save(
        &mut database,
        &data,
        saved_params_with_api("openai-chat", None, 1),
    )
    .unwrap_err()
    .to_string();
    assert!(error.contains("接口协议"), "{error}");
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "google-vertex"
    );
}

#[test]
fn an_unknown_protocol_is_rejected_before_anything_is_written() {
    for api in ["openai-chat", "google-gemini", "OpenAI-Completions", ""] {
        let data = data_dir();
        let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
        let error = save(
            &mut database,
            &data,
            saved_params_with_api(api, Some("sk-live-secret-1234"), 0),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("接口协议"), "{api}: {error}");
        let home = runtime_home(&data);
        assert!(!home.join(MODELS_FILE).exists(), "{api}");
        assert!(!home.join(SETTINGS_FILE).exists(), "{api}");
        assert!(!dsh_patch_file(&data).unwrap().exists(), "{api}");
        assert!(
            common::current(database.connection(), AdapterKind::Pi)
                .unwrap()
                .is_empty(),
            "{api}"
        );
        assert!(
            common::current(database.connection(), AdapterKind::DeepseekHarness)
                .unwrap()
                .is_empty(),
            "{api}"
        );
    }
}

#[test]
fn an_omitted_protocol_defaults_to_openai_completions() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let params: SaveParams = serde_json::from_value(json!({
        "baseUrl": "https://gateway.example/v1",
        "modelId": "oct-model",
        "keyRevision": 0,
    }))
    .unwrap();
    assert_eq!(params.api, None);
    let saved = save(&mut database, &data, params).unwrap();
    assert_eq!(saved["api"], DEFAULT_API);
    let models: Value = serde_json::from_str(
        &std::fs::read_to_string(runtime_home(&data).join(MODELS_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(models["providers"][PROVIDER_ID]["api"], DEFAULT_API);
}

#[test]
fn an_omitted_protocol_keeps_a_stored_anthropic_protocol() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"name":"MINE","baseUrl":"https://old.example/v1","apiKey":"$OCT_API_KEY","api":"anthropic-messages","models":[{"id":"oct-model","contextWindow":200000}]}}}"#,
    );
    // A save that does not carry an `api` keeps the protocol already in force.
    let saved = save(
        &mut database,
        &data,
        saved_params_without_api(Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(saved["api"], "anthropic-messages");
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(MODELS_FILE)).unwrap()).unwrap();
    let section = &models["providers"][PROVIDER_ID];
    assert_eq!(section["api"], "anthropic-messages");
    assert_eq!(section["name"], "MINE");
    assert_eq!(section["models"][0]["contextWindow"], 200000);
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "anthropic-messages"
    );
    // Anthropic is not the protocol DSH's fixed relay speaks, so its patch is never created.
    assert!(!dsh_patch_file(&data).unwrap().exists());
}

#[test]
fn an_omitted_protocol_keeps_the_protocol_the_selected_model_uses() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    // Pi prefers the model-level `api`, so that is the protocol the model is on right now.
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"baseUrl":"https://old.example/v1","apiKey":"$OCT_API_KEY","api":"openai-completions","models":[{"id":"oct-model","api":"anthropic-messages"}]}}}"#,
    );
    let saved = save(
        &mut database,
        &data,
        saved_params_without_api(Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(saved["api"], "anthropic-messages");
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(MODELS_FILE)).unwrap()).unwrap();
    let section = &models["providers"][PROVIDER_ID];
    assert_eq!(section["api"], "anthropic-messages");
    assert!(section["models"][0].get("api").is_none());
    assert!(!dsh_patch_file(&data).unwrap().exists());
}

#[test]
fn an_omitted_protocol_keeps_an_unknown_stored_protocol() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"baseUrl":"https://old.example/v1","apiKey":"$OCT_API_KEY","api":"google-vertex","models":[{"id":"oct-model"}]}}}"#,
    );
    let saved = save(
        &mut database,
        &data,
        saved_params_without_api(Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(saved["api"], "google-vertex");
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(MODELS_FILE)).unwrap()).unwrap();
    assert_eq!(models["providers"][PROVIDER_ID]["api"], "google-vertex");
    assert_eq!(
        get(database.connection(), &data).unwrap()["api"],
        "google-vertex"
    );
    // It is not a chat protocol, so DSH's own relay and credential stay untouched.
    assert!(!dsh_patch_file(&data).unwrap().exists());
    assert!(
        common::current(database.connection(), AdapterKind::DeepseekHarness)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_explicit_unknown_protocol_is_refused_unless_it_is_the_effective_one() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    // The section is on `google-vertex`; an older model entry still carries a stray unknown `api`.
    write(
        &home.join(MODELS_FILE),
        r#"{"providers":{"loom":{"baseUrl":"https://old.example/v1","apiKey":"$OCT_API_KEY","api":"google-vertex","models":[{"id":"oct-model"},{"id":"old-model","api":"openai-chat"}]}}}"#,
    );
    // A stray value stored on another model does not make a new unknown protocol acceptable.
    let error = save(
        &mut database,
        &data,
        saved_params_with_api("openai-chat", Some("sk-live-secret-1234"), 0),
    )
    .unwrap_err()
    .to_string();
    assert!(error.contains("接口协议"), "{error}");
    // Nothing moved: no key, no written protocol and no DSH patch.
    assert!(
        common::current(database.connection(), AdapterKind::Pi)
            .unwrap()
            .is_empty()
    );
    assert!(!dsh_patch_file(&data).unwrap().exists());
    let models: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join(MODELS_FILE)).unwrap()).unwrap();
    assert_eq!(models["providers"][PROVIDER_ID]["api"], "google-vertex");
    // The value in force is still admitted unchanged when it is passed explicitly.
    let kept = save(
        &mut database,
        &data,
        saved_params_with_api("google-vertex", Some("sk-live-secret-1234"), 0),
    )
    .unwrap();
    assert_eq!(kept["api"], "google-vertex");
    assert_eq!(
        common::current(database.connection(), AdapterKind::Pi).unwrap()[API_KEY_ENV],
        "sk-live-secret-1234"
    );
}

#[test]
fn an_env_only_save_writes_gateway_configuration_without_persisting_a_key() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);

    let saved = save(&mut database, &data, saved_params(None, 0)).unwrap();
    assert_eq!(saved["providerId"], "loom");
    assert_eq!(saved["baseUrl"], "https://gateway.example/v1");
    assert_eq!(saved["modelId"], "oct-model");
    assert!(
        !common::current(database.connection(), AdapterKind::Pi)
            .unwrap()
            .contains_key(API_KEY_ENV)
    );
    assert!(
        !common::current(database.connection(), AdapterKind::DeepseekHarness)
            .unwrap()
            .contains_key(API_KEY_ENV)
    );

    let written = std::fs::read_to_string(dsh_patch_file(&data).unwrap()).unwrap();
    let document: serde_yaml::Value = serde_yaml::from_str(&written).unwrap();
    let entries = document.as_sequence().unwrap();
    let llm = patch_entry(entries, DSH_MODEL_PLUGIN_ID).unwrap();
    let providers = yaml_field(yaml_field(llm, "config").unwrap(), "providers").unwrap();
    let relay = yaml_field(providers, DSH_PROVIDER_ID).unwrap();
    assert_eq!(yaml_text(relay, "api"), Some("openai-completions"));
    assert_eq!(yaml_text(relay, "apiKeyEnv"), Some(API_KEY_ENV));
    assert_eq!(yaml_text(relay, "reasoning"), Some("max"));
    assert!(yaml_field(relay, "apiKey").is_none());
    let models = yaml_field(relay, "models").unwrap().as_sequence().unwrap();
    assert_eq!(
        yaml_text(yaml_field(&models[0], "reasoningEfforts").unwrap(), "max"),
        Some("max")
    );
    let acp = patch_entry(entries, DSH_ACP_ENTRY_ID).unwrap();
    let acp_config = yaml_field(acp, "config").unwrap();
    assert_eq!(yaml_text(acp_config, "provider"), Some(DSH_PROVIDER_ID));
    assert_eq!(yaml_text(acp_config, "model"), Some(DSH_MODEL_ID));
}

#[test]
fn retired_managed_glm_catalog_rotates_to_deepseek_without_touching_the_key() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    save(
        &mut database,
        &data,
        SaveParams {
            base_url: "https://oct.agent-ai.vip/v1".into(),
            model_id: "glm-5.3".into(),
            api: Some(DEFAULT_API.into()),
            api_key: Some("sk-live-secret-1234".into()),
            reasoning: None,
            key_revision: 0,
            ..SaveParams::default()
        },
    )
    .unwrap();

    assert!(rotate_retired_managed_model(&mut database, &data).unwrap());
    let rotated = get(database.connection(), &data).unwrap();
    assert_eq!(rotated["modelId"], "deepseek-v4.1-flash");
    assert_eq!(rotated["modelIds"], json!(["deepseek-v4.1-flash"]));
    assert_eq!(rotated["keyLast4"], "1234");
    assert!(!rotated.to_string().contains("sk-live-secret-1234"));
    assert!(!rotate_retired_managed_model(&mut database, &data).unwrap());
}

#[test]
fn a_plaintext_api_key_is_rejected_and_never_rewritten() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let models_path = runtime_home(&data).join(MODELS_FILE);
    let plaintext = r#"{"providers":{"loom":{"baseUrl":"https://gateway.example","apiKey":"sk-plaintext","models":[]}}}"#;
    write(&models_path, plaintext);
    assert!(get(database.connection(), &data).is_err());
    assert!(
        save(
            &mut database,
            &data,
            saved_params(Some("sk-live-secret-1234"), 0)
        )
        .is_err()
    );
    assert_eq!(std::fs::read_to_string(&models_path).unwrap(), plaintext);
    assert!(
        common::current(database.connection(), AdapterKind::Pi)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn malformed_json_is_reported_and_never_overwritten() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let home = runtime_home(&data);
    let broken = "{\"providers\": {\"loom\": ";
    write(&home.join(MODELS_FILE), broken);
    assert!(get(database.connection(), &data).is_err());
    let error = save(
        &mut database,
        &data,
        saved_params(Some("sk-live-secret-1234"), 0),
    )
    .unwrap_err()
    .to_string();
    assert!(error.contains("models.json"), "{error}");
    assert_eq!(
        std::fs::read_to_string(home.join(MODELS_FILE)).unwrap(),
        broken
    );
    assert!(!home.join(SETTINGS_FILE).exists());
    assert!(
        common::current(database.connection(), AdapterKind::Pi)
            .unwrap()
            .is_empty()
    );
}

// `Mapping::get` needs a reference (the index trait is implemented for `&Value`); clippy's
// "remove the borrow" suggestion would pass the value by move and not compile.
#[allow(clippy::needless_borrows_for_generic_args)]
fn yaml_field<'a>(value: &'a serde_yaml::Value, name: &str) -> Option<&'a serde_yaml::Value> {
    value.as_mapping()?.get(&yaml_key(name))
}

fn yaml_text<'a>(value: &'a serde_yaml::Value, name: &str) -> Option<&'a str> {
    yaml_field(value, name)?.as_str()
}

fn patch_entry<'a>(entries: &'a [serde_yaml::Value], id: &str) -> Option<&'a serde_yaml::Value> {
    entries
        .iter()
        .find(|entry| yaml_text(entry, "id") == Some(id))
}

fn set_common(database: &mut Database, kind: AdapterKind, expected: i64, values: Value) {
    let prepared = common::prepare(
        database.connection(),
        kind,
        common::Edit {
            expected_revision: expected,
            json: values.to_string(),
        },
    )
    .unwrap();
    let transaction = database.connection_mut().transaction().unwrap();
    prepared.commit(&transaction).unwrap();
    transaction.commit().unwrap();
}

#[test]
fn acp_patch_preserves_user_configuration_and_replaces_only_the_owned_route() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let patch_path = dsh_patch_file(&data).unwrap();
    let original = r#"- id: user-theme
  config:
    theme: dark
    nested: { keep: true }
- id: llm-pi-ai
  config:
    marker: keep
    providers:
      other:
        api: openai-completions
        baseURL: https://other.example/v1
        apiKeyEnv: OTHER_API_KEY
        models:
          - id: other-model
      relay:
        api: old-protocol
        baseURL: https://old.example/v1
        apiKeyEnv: OLD_KEY
        models:
          - id: old-model
- id: acp
  config:
    provider: old-provider
    model: old-model
    extra: keep
- id: user-tail
  config:
    note: keep
"#;
    write(&patch_path, original);
    let original: serde_yaml::Value = serde_yaml::from_str(original).unwrap();
    let secret = format!("sk-synthetic-{}", uuid::Uuid::new_v4());

    let saved = save(&mut database, &data, saved_params(Some(&secret), 0)).unwrap();
    assert_eq!(saved["keyConfigured"], true);
    assert_eq!(saved["baseUrl"], "https://gateway.example/v1");

    let written = std::fs::read_to_string(&patch_path).unwrap();
    assert!(!written.contains(&secret));
    let document: serde_yaml::Value = serde_yaml::from_str(&written).unwrap();
    let entries = document.as_sequence().unwrap();
    assert_eq!(entries.len(), 4);
    let llm = patch_entry(entries, DSH_MODEL_PLUGIN_ID).unwrap();
    let config = yaml_field(llm, "config").unwrap();
    assert_eq!(yaml_text(config, "marker"), Some("keep"));
    let providers = yaml_field(config, "providers").unwrap();
    let other = yaml_field(providers, "other").unwrap();
    assert_eq!(yaml_text(other, "api"), Some("openai-completions"));
    assert_eq!(
        yaml_text(other, "baseURL"),
        Some("https://other.example/v1")
    );
    assert_eq!(yaml_text(other, "apiKeyEnv"), Some("OTHER_API_KEY"));
    assert_eq!(
        yaml_field(other, "models")
            .unwrap()
            .as_sequence()
            .unwrap()
            .len(),
        1
    );
    let relay = yaml_field(providers, DSH_PROVIDER_ID).unwrap();
    assert_eq!(yaml_text(relay, "api"), Some("openai-completions"));
    assert_eq!(
        yaml_text(relay, "baseURL"),
        Some("https://gateway.example/v1")
    );
    assert_eq!(yaml_text(relay, "apiKeyEnv"), Some(API_KEY_ENV));
    assert_eq!(yaml_text(relay, "reasoning"), Some("max"));
    let models = yaml_field(relay, "models").unwrap().as_sequence().unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(yaml_text(&models[0], "id"), Some(DSH_MODEL_ID));
    let efforts = yaml_field(&models[0], "reasoningEfforts").unwrap();
    assert_eq!(yaml_text(efforts, "max"), Some("max"));
    assert_eq!(
        yaml_field(&models[0], "contextWindow").unwrap().as_u64(),
        Some(DSH_CONTEXT_WINDOW)
    );
    assert_eq!(
        yaml_field(&models[0], "maxTokens").unwrap().as_u64(),
        Some(DSH_MAX_TOKENS)
    );
    let acp = patch_entry(entries, DSH_ACP_ENTRY_ID).unwrap();
    let acp_config = yaml_field(acp, "config").unwrap();
    assert_eq!(yaml_text(acp_config, "provider"), Some(DSH_PROVIDER_ID));
    assert_eq!(yaml_text(acp_config, "model"), Some(DSH_MODEL_ID));
    assert_eq!(yaml_text(acp_config, "extra"), Some("keep"));
    let original_entries = original.as_sequence().unwrap();
    assert_eq!(
        patch_entry(entries, "user-theme"),
        patch_entry(original_entries, "user-theme")
    );
    assert_eq!(
        patch_entry(entries, "user-tail"),
        patch_entry(original_entries, "user-tail")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&patch_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(
            std::fs::read_dir(patch_path.parent().unwrap())
                .unwrap()
                .all(|entry| !entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".tmp")),
            "the atomic temporary file must be gone"
        );
    }
}

#[test]
fn the_same_key_reaches_both_encrypted_common_environments_with_independent_revisions() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    // Pi is already at revision 2 while DSH is at revision 1: the DSH expectation must
    // come from DSH itself, never from the form's Pi revision.
    set_common(&mut database, AdapterKind::Pi, 0, json!({"PI_KEEP":"one"}));
    set_common(&mut database, AdapterKind::Pi, 1, json!({"PI_KEEP":"two"}));
    set_common(
        &mut database,
        AdapterKind::DeepseekHarness,
        0,
        json!({"DSH_KEEP":"keep"}),
    );
    let secret = format!("sk-synthetic-{}", uuid::Uuid::new_v4());
    save(&mut database, &data, saved_params(Some(&secret), 2)).unwrap();

    let pi = common::current(database.connection(), AdapterKind::Pi).unwrap();
    assert_eq!(pi[API_KEY_ENV], secret);
    assert_eq!(pi["PI_KEEP"], "two");
    let dsh = common::current(database.connection(), AdapterKind::DeepseekHarness).unwrap();
    assert_eq!(dsh[API_KEY_ENV], secret);
    assert_eq!(dsh["DSH_KEEP"], "keep");
    let pi_revision = common::get(database.connection(), AdapterKind::Pi).unwrap()["revision"]
        .as_i64()
        .unwrap();
    let dsh_revision =
        common::get(database.connection(), AdapterKind::DeepseekHarness).unwrap()["revision"]
            .as_i64()
            .unwrap();
    assert_eq!(pi_revision, 3);
    assert_eq!(dsh_revision, 2);

    for (kind, revision) in [
        (AdapterKind::Pi, pi_revision),
        (AdapterKind::DeepseekHarness, dsh_revision),
    ] {
        let ciphertext: Vec<u8> = database
            .connection()
            .query_row(
                "SELECT ciphertext FROM runtime_common_environment WHERE runtime_kind=?1 AND revision=?2",
                rusqlite::params![kind.as_str(), revision],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!String::from_utf8_lossy(&ciphertext).contains(&secret));
    }

    // No patch existed before, so LOOM appends exactly its two owned entries.
    let written = std::fs::read_to_string(dsh_patch_file(&data).unwrap()).unwrap();
    assert!(!written.contains(&secret));
    let document: serde_yaml::Value = serde_yaml::from_str(&written).unwrap();
    let entries = document.as_sequence().unwrap();
    assert_eq!(entries.len(), 2);
    let llm = patch_entry(entries, DSH_MODEL_PLUGIN_ID).unwrap();
    let providers = yaml_field(yaml_field(llm, "config").unwrap(), "providers").unwrap();
    let relay = yaml_field(providers, DSH_PROVIDER_ID).unwrap();
    assert_eq!(yaml_text(relay, "apiKeyEnv"), Some(API_KEY_ENV));
    assert_eq!(
        yaml_text(
            yaml_field(patch_entry(entries, DSH_ACP_ENTRY_ID).unwrap(), "config").unwrap(),
            "provider",
        ),
        Some(DSH_PROVIDER_ID)
    );
}

#[test]
fn malformed_acp_patch_is_reported_and_never_overwritten_or_bypassed() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let patch_path = dsh_patch_file(&data).unwrap();
    let broken = "- id: [unterminated\n";
    write(&patch_path, broken);
    let error = save(
        &mut database,
        &data,
        saved_params(Some("sk-live-secret-1234"), 0),
    )
    .unwrap_err()
    .to_string();
    assert!(error.contains("cordis.patch.yml"), "{error}");
    assert_eq!(std::fs::read_to_string(&patch_path).unwrap(), broken);
    assert!(!runtime_home(&data).join(MODELS_FILE).exists());
    assert!(
        common::current(database.connection(), AdapterKind::Pi)
            .unwrap()
            .is_empty()
    );
    assert!(
        common::current(database.connection(), AdapterKind::DeepseekHarness)
            .unwrap()
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn a_symlinked_acp_patch_is_refused_before_any_key_is_stored() {
    let data = data_dir();
    let mut database = crate::test_support::fresh_schema_database_fast_at(&data);
    let patch_path = dsh_patch_file(&data).unwrap();
    std::fs::create_dir_all(patch_path.parent().unwrap()).unwrap();
    let target = data.join("outside-patch.yml");
    write(&target, "- id: outside\n");
    std::os::unix::fs::symlink(&target, &patch_path).unwrap();
    let error = save(
        &mut database,
        &data,
        saved_params(Some("sk-live-secret-1234"), 0),
    )
    .unwrap_err()
    .to_string();
    assert!(
        error.contains("symbolic") || error.contains("symlink"),
        "{error}"
    );
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "- id: outside\n");
    assert!(
        std::fs::symlink_metadata(&patch_path)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(!runtime_home(&data).join(MODELS_FILE).exists());
    assert!(
        common::current(database.connection(), AdapterKind::Pi)
            .unwrap()
            .is_empty()
    );
    assert!(
        common::current(database.connection(), AdapterKind::DeepseekHarness)
            .unwrap()
            .is_empty()
    );
}
