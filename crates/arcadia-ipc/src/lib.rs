//! Dispatcher de comandos entre a interface nativa e os serviços do Arcadia.

mod achievements_service;
pub mod catalog_service;
pub mod channels;
pub mod diagnostics;
pub mod download_service;
pub mod fixes_service;
pub mod game_log_service;
pub mod launch_runtime;
pub mod legendary_service;
pub mod media_service;
pub mod news;
pub mod protondb;
mod plugin_detection;
pub mod realtime;
pub mod cover_cache;
pub mod sysinfo_cache;
pub mod discord_rpc;
pub mod updater_backend;
pub mod updater_service;
pub mod steam_service;
pub mod trailer_service;
pub mod wine_service;

/// Versão-base do cliente Electron que este port substitui.
pub const APP_VERSION: &str = "1.6.0";

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;

use arcadia_api::auth::Session;
use arcadia_api::{ApiClient, Error as ApiFailure, SessionPersistence};
use arcadia_store::accounts::{account_file, AccountScope};
use arcadia_store::config::{read_config, write_config_patch};
use arcadia_store::library::read_games;
use arcadia_media::http::{Fetcher, HttpClientFetcher};
use arcadia_achievements::runtime::{AchievementsRuntime, CaptureGate};
use arcadia_catalog::hosters::DebridClient;
use arcadia_emulators::registry::{EmulatorRegistry, RegistryOptions};
use arcadia_emulators::resolve::ResolveLaunchRequest;
use arcadia_retro::catalog::{RetroCatalog, RetroCatalogV2, RetroServerCatalog};
use arcadia_fixes::catalog::FixType;
use arcadia_fixes::exec::FixExecutors;
use arcadia_fixes::plan::ApplyRequest;
use arcadia_ra::client::RetroAchievementsClient;
use arcadia_ra::session::{RaConfigStorage, RaSession};
use arcadia_retro::repository::RetroLibrary;
use arcadia_steamstore::depot::DepotClient;
use arcadia_steamstore::library::{
    add_pending_stub, find_steam_base, game_install_dir_or, read_pending_games,
    register_slssteam, remove_downloaded, remove_from_steam, remove_pending_stub,
    steam_base_candidates, steam_libraries, GameRef, LibraryFs,
    SystemFs,
};
use arcadia_steamstore::store::{StoreClient, StoreConfig};
use arcadia_catalog::http::HttpClientFetcher as CatalogFetcher;
use arcadia_catalog::sources::{ChallengeSolver, FsSourceStorage, NoChallenge, SourceRegistry};
use arcadia_plugins::ipc::{plugin_id_from_ipc, PluginIpc};
use arcadia_plugins::registry::PluginRegistry;
use arcadia_media::HltbClient;
use arcadia_social::community::{CommunityService, PageOptions};
use arcadia_social::friends::FriendsService;
use arcadia_sync::{SyncEngine, SyncError, SyncReport, SyncState};

use arcadia_download::manager::FilePersistence;

use crate::download_service::{DownloadService, DownloadServiceConfig};
pub use crate::launch_runtime::{EventSink, LaunchRuntime};

/// Injeta o jogo na Steam quando a integração SLSsteam está ligada.
///
/// O `.lua` completo sai do zip do Hubcap (chave no header). Sem a chave da
/// API, grava só `addappid(appid)` para o jogo aparecer; as chaves de depot
/// ficam para quando a chave for salva e o jogo for adicionado de novo.
async fn add_to_steam_async(
    state: &AppState,
    channel: &str,
    args: &[Value],
) -> Result<Value, IpcError> {
    let enabled = state.with_plugins(channel, |registry| {
        registry
            .get("slssteam")
            .is_some_and(|item| item.enabled)
    })?;
    if !enabled {
        return Ok(json!({ "ok": false, "plugin": "slssteam" }));
    }
    let payload = args.first().cloned().unwrap_or_else(|| json!({}));
    let appid = payload
        .get("appid")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if appid.is_empty() || !appid.chars().all(|character| character.is_ascii_digit()) {
        return Ok(json!({ "ok": false, "error": "appid inválido" }));
    }
    let token = payload
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let dlcs = payload
        .get("dlcs")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let home = arcadia_store::paths::home_dir();
    let fs = SystemFs;
    let base = find_steam_base(&steam_base_candidates(&home), &fs);
    let Some(base) = base else {
        return Ok(json!({ "ok": false, "error": "instalação da Steam não encontrada" }));
    };
    let client = state.store_client(channel)?;
    let lua = match client.hubcap_manifest_lua(&appid).await {
        Ok(Some(script)) => script,
        Ok(None) => format!("addappid({appid})\n"),
        Err(error) => return Ok(json!({ "ok": false, "error": error.to_string() })),
    };
    let stplug = base.join("config").join("stplug-in");
    if let Err(error) = LibraryFs::create_dir_all(&fs, &stplug) {
        return Ok(json!({ "ok": false, "error": error.to_string() }));
    }
    if let Err(error) = LibraryFs::write(&fs, &stplug.join(format!("{appid}.lua")), &lua) {
        return Ok(json!({ "ok": false, "error": error.to_string() }));
    }
    let config_path = home.join(".config").join("SLSsteam").join("config.yaml");
    let current = LibraryFs::read_to_string(&fs, &config_path).unwrap_or_default();
    let updated = register_slssteam(&current, &appid, &token, &dlcs);
    if let Some(parent) = config_path.parent() {
        if let Err(error) = LibraryFs::create_dir_all(&fs, parent) {
            return Ok(json!({ "ok": false, "error": error.to_string() }));
        }
    }
    if let Err(error) = LibraryFs::write(&fs, &config_path, &updated) {
        return Ok(json!({ "ok": false, "error": error.to_string() }));
    }
    Ok(json!({ "ok": true }))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Clone, Serialize)]
pub struct IpcError {
    pub code: String,
    pub message: String,
    pub channel: String,
}

impl IpcError {
    pub fn new(code: &str, message: impl Into<String>, channel: &str) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            channel: channel.to_string(),
        }
    }

    fn not_ported(channel: &str) -> Self {
        Self::new("not_ported", format!("canal ainda não portado: {channel}"), channel)
    }

    fn unknown(channel: &str) -> Self {
        Self::new("unknown_channel", format!("canal fora do contrato: {channel}"), channel)
    }

    fn invalid(channel: &str, message: impl Into<String>) -> Self {
        Self::new("invalid_args", message, channel)
    }
}

impl fmt::Display for IpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {} ({})", self.code, self.message, self.channel)
    }
}

impl std::error::Error for IpcError {}

/// Estado compartilhado entre os handlers.
pub struct AppState {
    pub data_dir: PathBuf,
    pub mode: Mutex<String>,
    api: Option<Arc<ApiClient>>,
    session: Mutex<Option<Session>>,
    account: Mutex<Option<String>>,
    sync: Mutex<Option<SyncEngine>>,
    friends: Mutex<Option<FriendsService>>,
    community: Mutex<Option<CommunityService>>,
    pub launch: LaunchRuntime,
    pub downloads: Arc<DownloadService<FilePersistence>>,
    /// Auto-update do canal empacotado (AppImage/NSIS).
    pub updater: crate::updater_service::UpdateService,
    /// Rich Presence do Discord (silencioso quando desligado).
    pub discord: crate::discord_rpc::DiscordRpc,
    /// Canais realtime (friends/library/achievements).
    pub realtime: Arc<crate::realtime::Realtime>,
    /// Cache local das capas Retro (baixa uma vez, reduz, guarda em disco).
    pub covers: crate::cover_cache::CoverCache,
    /// Requisitos e tamanho por jogo. Sem ele cada clique na página de um jogo
    /// pagava 1,4–2,2 s de rede; ver `sysinfo_cache`.
    pub sysinfo: crate::sysinfo_cache::SysinfoCache,
    /// Processo do wrapper XInput, quando ativo. `gamepadStatus` lê daqui em
    /// vez de devolver um stub — antes o canal sempre dizia `running: false`.
    pub gamepad: Mutex<Option<std::process::Child>>,
    pub news: news::NewsCache,
    plugins: Mutex<Option<PluginRegistry>>,
    sources: Mutex<Option<(String, Arc<SourceRegistry>)>>,
    source_challenge: Arc<dyn ChallengeSolver>,
    store: Mutex<Option<Arc<StoreClient>>>,
    emulators: Mutex<Option<EmulatorRegistry>>,
    retro: Mutex<Option<Arc<RetroCatalogV2>>>,
    retro_server: Mutex<Option<Arc<RetroServerCatalog>>>,
    fixes_exec: Mutex<Option<FixExecutors>>,
    achievements_runtime: Mutex<Option<AchievementsRuntime>>,
    achievements_http: Arc<dyn arcadia_achievements::steam_page::AchievementsHttp>,
    background_events: Mutex<Option<EventSink>>,
    boot_session: Mutex<Option<Session>>,
    boot_restored: OnceCell<()>,
}

/// Override explícito para instalações com um worker próprio.
fn torrent_worker_from_env() -> Option<PathBuf> {
    let raw = std::env::var("ARCADIA_TORRENT_WORKER").ok()?;
    let path = PathBuf::from(raw.trim());
    path.is_file().then_some(path)
}

impl AppState {
    pub fn new(data_dir: PathBuf) -> Self {
        Self::build(data_dir, None, None)
    }

    pub fn with_api(data_dir: PathBuf, api: Arc<ApiClient>) -> Self {
        Self::with_runtime_resources(data_dir, Some(api), None)
    }

    /// Configura os recursos distribuídos antes de iniciar os serviços.
    pub fn with_runtime_resources(
        data_dir: PathBuf,
        api: Option<Arc<ApiClient>>,
        torrent_worker: Option<PathBuf>,
    ) -> Self {
        let state = Self::build(data_dir, api, torrent_worker);
        if state.api.is_some() {
            state.load_boot_session();
        }
        state
    }

    fn build(
        data_dir: PathBuf,
        api: Option<Arc<ApiClient>>,
        torrent_worker: Option<PathBuf>,
    ) -> Self {
        let config = arcadia_store::config::read_config(&data_dir);
        let config_console = ["start_in_console_mode", "launch_in_console_mode"]
            .iter()
            .any(|key| config.get(key).and_then(Value::as_bool) == Some(true));
        let mode = std::env::var("ARCADIA_MODE")
            .ok()
            .filter(|mode| mode == "console" || mode == "desktop")
            .unwrap_or_else(|| {
                if config_console {
                    "console".to_string()
                } else {
                    "desktop".to_string()
                }
            });
        let detected = plugin_detection::detect(&data_dir);
        let plugins = PluginRegistry::with_standard_builtins(&data_dir, detected.slssteam, detected.luatools).ok();
        let mut dl_config = DownloadServiceConfig::new(&data_dir);
        if let Some(worker) = torrent_worker_from_env().or(torrent_worker) {
            dl_config.torrent_worker = worker;
        }
        let mut downloads = DownloadService::open(&data_dir, dl_config);
        if let Some(api) = &api {
            downloads = downloads.with_debrid_fetcher(Arc::new(CatalogFetcher::new(api.http().clone())));
        }
        let downloads = Arc::new(downloads);
        let updater = crate::updater_service::UpdateService::new(data_dir.clone(), APP_VERSION);
        let dir_covers = data_dir.clone();
        // O cliente lê a config a cada chamada: mudar o toggle nas
        // Configurações tem efeito sem reiniciar.
        let discord = {
            let dir = data_dir.clone();
            crate::discord_rpc::DiscordRpc::new(move || {
                let config = arcadia_store::config::read_config(&dir);
                let ligado = config
                    .get("discord_rich_presence")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !ligado {
                    return None;
                }
                let id = std::env::var("ARCADIA_DISCORD_CLIENT_ID")
                    .ok()
                    .or_else(|| {
                        config
                            .get("discord_client_id")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| crate::discord_rpc::DEFAULT_CLIENT_ID.to_string());
                let id = id.trim().to_string();
                (!id.is_empty()).then_some(id)
            })
        };
        Self {
            data_dir,
            mode: Mutex::new(mode),
            api,
            session: Mutex::new(None),
            account: Mutex::new(None),
            sync: Mutex::new(None),
            friends: Mutex::new(None),
            community: Mutex::new(None),
            launch: LaunchRuntime::new(),
            downloads,
            updater,
            discord,
            realtime: Arc::new(crate::realtime::Realtime::new()),
            covers: crate::cover_cache::CoverCache::new(&dir_covers),
            sysinfo: crate::sysinfo_cache::SysinfoCache::new(),
            gamepad: Mutex::new(None),
            news: news::NewsCache::default(),
            plugins: Mutex::new(plugins),
            sources: Mutex::new(None),
            source_challenge: Arc::new(NoChallenge),
            store: Mutex::new(None),
            emulators: Mutex::new(None),
            retro: Mutex::new(None),
            retro_server: Mutex::new(None),
            fixes_exec: Mutex::new(None),
            achievements_runtime: Mutex::new(None),
            achievements_http: Arc::new(achievements_service::SteamHttp::default()),
            background_events: Mutex::new(None),
            boot_session: Mutex::new(None),
            boot_restored: OnceCell::new(),
        }
    }

    pub fn mode(&self) -> String {
        lock(&self.mode).clone()
    }

    pub fn account(&self) -> Option<String> {
        lock(&self.account).clone()
    }

    pub fn access_token(&self) -> Option<String> {
        self.current_session()
            .map(|session| session.access_token)
            .filter(|token| !token.is_empty())
    }

    pub fn api(&self) -> Option<&Arc<ApiClient>> {
        self.api.as_ref()
    }

    fn source_registry(&self, channel: &str) -> Result<Arc<SourceRegistry>, IpcError> {
        let account = self.account().unwrap_or_default();
        if let Some((cached, registry)) = lock(&self.sources).as_ref() {
            if cached == &account {
                return Ok(Arc::clone(registry));
            }
        }
        let api = self.api().ok_or_else(|| {
            IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
        })?;
        let registry_dir = match self.account() {
            Some(user) => arcadia_store::accounts::account_dir(&self.data_dir, &user),
            None => self.data_dir.clone(),
        };
        let storage = FsSourceStorage::with_registry(&self.data_dir, registry_dir);
        let fetcher = CatalogFetcher::new(api.http().clone());
        let mut registry = SourceRegistry::new(
            Arc::new(storage),
            Arc::new(fetcher),
        ).with_challenge(Arc::clone(&self.source_challenge));
        if let Some(catalog) = catalog_service::client(self) {
            registry = registry.with_catalog(Arc::new(catalog));
        }
        let registry = Arc::new(registry);
        *lock(&self.sources) = Some((account, Arc::clone(&registry)));
        Ok(registry)
    }

    /// O shell fornece o navegador de verificação sem acoplar GTK/Tauri ao IPC.
    pub fn set_source_challenge_solver(&mut self, solver: Arc<dyn ChallengeSolver>) {
        self.source_challenge = Arc::clone(&solver);
        if let Some((_, registry)) = lock(&self.sources).as_ref() {
            registry.as_ref().clone().with_challenge(solver);
        }
    }

    fn emit_background(&self, event: &str, payload: Value) {
        if let Some(sink) = lock(&self.background_events).clone() {
            sink(event, payload);
        }
    }

    fn with_achievements<T>(
        &self,
        action: impl FnOnce(&mut AchievementsRuntime) -> T,
    ) -> Option<T> {
        let mut guard = lock(&self.achievements_runtime);
        if guard.is_none() {
            let steam_root = steam_service::steam_root();
            let appids: Vec<String> =
                read_games(&self.data_dir, self.account().as_deref())
                    .iter()
                    .filter_map(|game| {
                        game.get("id")
                            .and_then(Value::as_str)
                            .and_then(|id| id.strip_prefix("steam:"))
                            .map(str::to_string)
                    })
                    .collect();
            *guard = Some(AchievementsRuntime::system(
                &self.data_dir,
                self.account().unwrap_or_default(),
                steam_root,
                appids,
            ));
        }
        guard.as_mut().map(action)
    }

    fn capture_gate(&self) -> bool {
        read_config(&self.data_dir)
            .get("achievements_auto_capture")
            .and_then(Value::as_bool)
            .unwrap_or(true)
    }

    /// `achievements:schemas:load` — rebuild de schemas sem rede.
    pub fn achievements_schemas_load(&self) -> Value {
        let gate = self.capture_gate();
        let result = self.with_achievements(|runtime| {
            let report = runtime.catch_up_with_gate(CaptureGate::from(gate));
            json!({
                "ok": true,
                "updated": report.updated,
                "total": report.total,
                "totalAppids": report.total_appids,
                "errors": report.errors.len()
            })
        });
        result.unwrap_or_else(|| json!({ "ok": false, "error": "steam_ausente" }))
    }

    /// Poll de 15 s: persiste novos unlocks e emite o evento de toast.
    pub fn achievements_tick(&self) -> usize {
        let gate = self.capture_gate();
        let result = self.with_achievements(|runtime| {
            let report = runtime.tick_with_gate(CaptureGate::from(gate));
            if report.skipped {
                return 0;
            }
            let mut emitted = 0;
            for unlock in report.unlocks() {
                self.emit_background("achievement:unlocked", unlock.toast_value());
                emitted += 1;
            }
            for revoke in report.revocations() {
                self.emit_background("achievement:revoked", revoke.to_value());
            }
            emitted
        });
        result.unwrap_or(0)
    }

    /// `steam:capturarAgora`: força uma passada e faz catch-up imediato.
    pub fn achievements_capture_now(&self) -> Value {
        let result = self.with_achievements(|runtime| {
            runtime.force_next_capture();
            let catch_up = runtime.catch_up_with_gate(CaptureGate::forced());
            let report = runtime.tick_with_gate(CaptureGate::forced());
            let mut emitted = 0;
            for unlock in report.unlocks() {
                self.emit_background("achievement:unlocked", unlock.toast_value());
                emitted += 1;
            }
            json!({
                "ok": true,
                "updated": catch_up.updated,
                "unlocked": emitted
            })
        });
        result.unwrap_or_else(|| json!({ "ok": false, "motivo": "steam_ausente" }))
    }

    fn ra_session(&self) -> RaSession {
        RaSession::new(
            RetroAchievementsClient::new(),
            RaFileStorage {
                data_dir: self.data_dir.clone(),
            },
        )
    }

    fn store_client(&self, channel: &str) -> Result<Arc<StoreClient>, IpcError> {
        if let Some(client) = lock(&self.store).clone() {
            // A chave do Hubcap pode ter sido salva depois que o cliente foi
            // montado. Sem reler, a injeção continua achando que não há chave.
            let config = arcadia_store::config::read_config(&self.data_dir);
            let key = config
                .get("hubcap_api_key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|key| !key.is_empty())
                .map(str::to_string);
            if client.config().hubcap_api_key.as_deref() != key.as_deref() {
                *lock(&self.store) = None;
            } else {
                return Ok(client);
            }
        }
        let api = self.api().ok_or_else(|| {
            IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
        })?;
        let config = arcadia_store::config::read_config(&self.data_dir);
        let language = config
            .get("language")
            .and_then(Value::as_str)
            .unwrap_or("pt-BR");
        let country = config
            .get("region")
            .and_then(Value::as_str)
            .unwrap_or("BR")
            .to_lowercase();
        let settings = StoreConfig::new()
            .with_language(language)
            .with_country(country)
            .with_hubcap_key(
                config
                    .get("hubcap_api_key")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            );
        let fetcher: Arc<dyn arcadia_catalog::http::Fetcher> =
            Arc::new(CatalogFetcher::new(api.http().clone()));
        let mut client = StoreClient::new(fetcher, settings);
        if let Some(catalog) = catalog_service::client(self) {
            client = client.with_catalog(catalog);
        }
        let client = Arc::new(client);
        // Cache em disco: sem isto, todo boot paga a latência de rede inteira
        // na primeira abertura da Home (medido: 3.603 ms). O snapshot só
        // sobrevive se o TTL ainda valer — `restore_caches` filtra o velho.
        if let Ok(Some(snapshot)) = read_store_cache(&self.data_dir) {
            client.restore_caches(snapshot);
        }
        if self.access_token().is_some() {
            *lock(&self.store) = Some(Arc::clone(&client));
        }
        Ok(client)
    }

    fn retro_catalog(&self, channel: &str) -> Result<Arc<RetroCatalogV2>, IpcError> {
        let mut guard = lock(&self.retro);
        if guard.is_none() {
            let api = self.api().ok_or_else(|| {
                IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
            })?;
            let fetcher: Arc<dyn arcadia_catalog::http::Fetcher> =
                Arc::new(CatalogFetcher::new(api.http().clone()));
            let v1 = Arc::new(RetroCatalog::new(&self.data_dir, fetcher));
            *guard = Some(Arc::new(RetroCatalogV2::new(&self.data_dir, v1)));
        }
        guard.as_ref().cloned().ok_or_else(|| {
            IpcError::new("retro_unavailable", "catálogo retrô indisponível", channel)
        })
    }

    /// Vitrine retrô: servidor primeiro (arte real), repositório local como fallback.
    fn retro_server_catalog(&self, channel: &str) -> Result<Arc<RetroServerCatalog>, IpcError> {
        if let Some(catalog) = lock(&self.retro_server).clone() {
            return Ok(catalog);
        }
        let local = self.retro_catalog(channel)?;
        let mut catalog = RetroServerCatalog::new(local);
        if let Some(client) = catalog_service::client(self) {
            catalog = catalog.with_remote(Arc::new(catalog_service::CatalogRemote::new(client)));
        }
        let catalog = Arc::new(catalog);
        *lock(&self.retro_server) = Some(Arc::clone(&catalog));
        Ok(catalog)
    }

    fn with_emulators<T>(
        &self,
        channel: &str,
        action: impl FnOnce(&EmulatorRegistry) -> T,
    ) -> Result<T, IpcError> {
        let mut guard = lock(&self.emulators);
        if guard.is_none() {
            let mut options = RegistryOptions::default();
            options.data_dir = self.data_dir.clone();
            *guard = Some(EmulatorRegistry::new(options));
        }
        let registry = guard.as_ref().ok_or_else(|| {
            IpcError::new("emulators_unavailable", "registry indisponível", channel)
        })?;
        Ok(action(registry))
    }

    fn with_plugins<T>(
        &self,
        channel: &str,
        action: impl FnOnce(&PluginRegistry) -> T,
    ) -> Result<T, IpcError> {
        let detected = plugin_detection::detect(&self.data_dir);
        let mut guard = lock(&self.plugins);
        let registry = guard.as_mut().ok_or_else(|| {
            IpcError::new("plugins_unavailable", "registro de plugins indisponível", channel)
        })?;
        registry.set_builtin_installed("slssteam", detected.slssteam);
        registry.set_builtin_installed("luatools-fixes", detected.luatools);
        Ok(action(registry))
    }

    /// Eventos de background (launch/monitor) vão para a janela via este sink.
    pub fn set_event_sink(&self, sink: EventSink) {
        *lock(&self.background_events) = Some(Arc::clone(&sink));
        self.realtime.set_sink(Arc::clone(&sink));
        self.downloads.set_event_sink(Arc::clone(&sink));
        let done_sink = Arc::clone(&sink);
        self.downloads.set_done_sink(Arc::new(move |item| {
            done_sink("store:downloaded", item);
            done_sink("library:changed", json!({ "source": "downloads" }));
        }));
        self.launch.set_event_sink(sink);
    }

    fn load_boot_session(&self) {
        match arcadia_store::session::load_session(&self.data_dir) {
            Ok(Some(value)) => match serde_json::from_value::<Session>(value) {
                Ok(session) => {
                    self.install_session_memory(&session);
                    *lock(&self.boot_session) = Some(session);
                }
                Err(error) => eprintln!("[boot] session.json ilegível: {error}"),
            },
            Ok(None) => {}
            Err(error) => eprintln!("[boot] sessão não restaurada: {error}"),
        }
    }

    fn install_session_memory(&self, session: &Session) {
        // Troca de conta invalida engines/serviços: escopo é imutável por sessão.
        *lock(&self.friends) = None;
        *lock(&self.community) = None;
        // Os clientes de catálogo ficam vinculados à conta que os criou.
        *lock(&self.store) = None;
        *lock(&self.retro_server) = None;
        let mut sync = lock(&self.sync);
        let account = account_from_session(session);
        let mut current_session = lock(&self.session);
        if current_session.as_ref().and_then(Session::user_id) != session.user_id()
            || sync
                .as_ref()
                .is_some_and(|engine| engine.scope().active() != account.as_deref())
        {
            *sync = None;
        }
        *lock(&self.account) = account;
        *current_session = Some(session.clone());
    }

    /// Engine de sync do usuário ativo. Criado sob demanda e em pull-only.
    fn sync_engine(&self, channel: &str) -> Result<SyncEngine, IpcError> {
        let mut sync = lock(&self.sync);
        if let Some(engine) = sync.as_ref() {
            return Ok(engine.clone());
        }
        let api = self.api().ok_or_else(|| {
            IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
        })?;
        let account = self
            .account()
            .ok_or_else(|| IpcError::new("nao_logado", "sessão ausente", channel))?;
        let scope = AccountScope::with_active(self.data_dir.clone(), Some(&account));
        let engine = SyncEngine::new((**api).clone(), scope);
        // O registro de fontes é dado de conta: adicionar/remover precisa
        // refletir no servidor. Biblioteca/conquistas continuam pull-only.
        engine.set_push_sources(true);
        *sync = Some(engine.clone());
        Ok(engine)
    }

    fn friends_service(&self, channel: &str) -> Result<FriendsService, IpcError> {
        if let Some(service) = lock(&self.friends).clone() {
            return Ok(service);
        }
        let api = self.api().ok_or_else(|| {
            IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
        })?;
        let account = self
            .account()
            .ok_or_else(|| IpcError::new("nao_logado", "sessão ausente", channel))?;
        let scope = AccountScope::with_active(self.data_dir.clone(), Some(account.as_str()));
        let service = FriendsService::new((**api).clone(), scope);
        *lock(&self.friends) = Some(service.clone());
        Ok(service)
    }

    fn community_service(&self, channel: &str) -> Result<CommunityService, IpcError> {
        if let Some(service) = lock(&self.community).clone() {
            return Ok(service);
        }
        let api = self.api().ok_or_else(|| {
            IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
        })?;
        let account = self
            .account()
            .ok_or_else(|| IpcError::new("nao_logado", "sessão ausente", channel))?;
        let scope = AccountScope::with_active(self.data_dir.clone(), Some(account.as_str()));
        let service = CommunityService::new((**api).clone(), scope);
        *lock(&self.community) = Some(service.clone());
        Ok(service)
    }

    /// Instala a sessão salva no cliente HTTP uma única vez por boot.
    pub async fn ensure_boot_session(&self) {
        let Some(api) = self.api.clone() else {
            return;
        };
        self.boot_restored
            .get_or_init(|| async move {
                let session = lock(&self.boot_session).take();
                if let Some(session) = &session {
                    api.auth()
                        .set_session_optimistic(session.clone(), false)
                        .await;
                }
                api.auth()
                    .set_session_persistence(Arc::new(SavedSession(self.data_dir.clone())));
                self.keep_session_alive(&api);
                if let Some(session) = &session {
                    // Sem isto o boot restaurava a identidade mas não puxava a
                    // biblioteca/achievements/playtime do servidor.
                    trigger_reconcile(self, session);
                }
            })
            .await;
    }

    pub async fn warm_store(&self) {
        // Sem a sessão instalada o cliente sairia sem Bearer (401 no catálogo).
        self.ensure_boot_session().await;
        if let Ok(client) = self.store_client("warm") {
            let _ = client.warm().await;
        }
    }

    fn keep_session_alive(&self, api: &ApiClient) {
        let auth = api.auth().clone();
        let mut events = auth.on_auth_state_change();
        let base_url = api.config().url.clone();
        let realtime = Arc::downgrade(&self.realtime);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut joined_token = None;
            loop {
                let Some(channels) = realtime.upgrade() else {
                    return;
                };
                let session = auth.session_snapshot();
                let token = session.as_ref().map(|session| session.access_token.as_str());
                if joined_token.as_deref() != token {
                    channels.parar_tudo();
                    if let Some(session) = session {
                        if let Some(user_id) = session.user_id() {
                            channels.assinar_sessao(&base_url, user_id, &session.access_token);
                        }
                        joined_token = Some(session.access_token);
                    } else {
                        joined_token = None;
                    }
                }
                drop(channels);

                tokio::select! {
                    _ = interval.tick() => {
                        let _ = auth.refresh_session_if_due().await;
                    }
                    event = events.recv() => {
                        if matches!(event, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                            return;
                        }
                    }
                }
            }
        });
    }

    fn current_session(&self) -> Option<Session> {
        if self.boot_restored.initialized() {
            return self
                .api
                .as_ref()
                .and_then(|api| api.auth().session_snapshot());
        }
        lock(&self.session).clone()
    }

    fn forget_session(&self) {
        *lock(&self.friends) = None;
        *lock(&self.community) = None;
        *lock(&self.store) = None;
        *lock(&self.retro_server) = None;
        let mut sync = lock(&self.sync);
        *lock(&self.session) = None;
        *lock(&self.account) = None;
        *sync = None;
    }
}

#[derive(Debug)]
struct SavedSession(PathBuf);

impl SessionPersistence for SavedSession {
    fn store(&self, session: Option<&Session>) {
        let result = match session {
            Some(session) => serde_json::to_value(session)
                .map_err(|error| error.to_string())
                .and_then(|value| {
                    arcadia_store::session::save_session(&self.0, &value)
                        .map_err(|error| error.to_string())
                }),
            None => arcadia_store::session::clear_session(&self.0).map_err(|error| error.to_string()),
        };
        if let Err(error) = result {
            eprintln!("[session] não foi possível persistir: {error}");
        }
    }
}

fn account_from_session(session: &Session) -> Option<String> {
    session
        .user
        .get("user_metadata")
        .and_then(|metadata| metadata.get("username"))
        .and_then(Value::as_str)
        .or_else(|| session.user.get("username").and_then(Value::as_str))
        .map(str::trim)
        .filter(|username| !username.is_empty())
        .map(str::to_string)
}

fn safe_session_value(session: &Session) -> Value {
    serde_json::to_value(session)
        .ok()
        .and_then(|value| arcadia_contracts::safe_account_session(&value))
        .unwrap_or(Value::Null)
}

fn api_failure_message(error: &ApiFailure) -> String {
    match error {
        ApiFailure::Api(api) => {
            if api
                .message
                .to_ascii_lowercase()
                .contains("invalid login credentials")
            {
                "credenciais_invalidas".to_string()
            } else {
                api.message.clone()
            }
        }
        ApiFailure::Transport(_) => "rede_indisponivel".to_string(),
        ApiFailure::Decode(_) => "resposta_invalida".to_string(),
    }
}

fn valid_username(username: &str) -> bool {
    let chars: Vec<char> = username.chars().collect();
    (3..=20).contains(&chars.len())
        && chars
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_')
}

fn valid_email(email: &str) -> bool {
    let mut parts = email.split('@');
    let (Some(user), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !user.is_empty()
        && !user.contains(char::is_whitespace)
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !domain.contains(char::is_whitespace)
}

/// Superfície mínima que o IPC precisa da janela. Mantém o crate testável
/// sem Tauri.
pub trait Shell: Send + Sync {
    fn minimize(&self);
    fn toggle_maximize(&self);
    fn close(&self);
    fn quit(&self);
    fn set_fullscreen(&self, on: bool) -> Result<(), String>;
    fn toggle_fullscreen(&self) -> Result<(), String>;
    fn is_focused(&self) -> bool;
    fn boot_video(&self) -> Option<Vec<u8>>;
    fn emit(&self, event: &str, payload: Value);

    /// Abre um caminho no visualizador padrão do SO.
    ///
    /// O shell real pode sobrescrever (por exemplo, com o opener da janela).
    /// Linux/macOS usam o abridor do sistema; no Windows o caminho vai direto
    /// para `ShellExecuteW`, sem passar por `cmd`/PowerShell. Os testes
    /// sobrescrevem para não executar processos do SO.
    fn open_path(&self, path: &Path) -> Result<(), String> {
        #[cfg(windows)]
        {
            return open_path_windows(path);
        }

        #[cfg(not(windows))]
        {
            let mut command = if cfg!(target_os = "macos") {
                let mut command = std::process::Command::new("open");
                command.arg(path);
                command
            } else {
                let mut command = std::process::Command::new("xdg-open");
                command.arg(path);
                command
            };
            let mut child = command
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|error| error.to_string())?;
            // Espera em thread separada: abrir um editor de terminal não pode
            // prender o IPC, e o wait evita processo zumbi.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(())
        }
    }
}

/// Abre `path` no visualizador padrão do Windows via `ShellExecuteW`.
///
/// O caminho é uma única string larga entregue à API do shell; não há
/// concatenação em linha de comando, então `&`, `%VAR%` e espaços no nome não
/// são interpretados. Códigos de retorno até 32 indicam erro (contrato da API).
#[cfg(windows)]
fn open_path_windows(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    const SW_SHOWNORMAL: i32 = 1;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut std::ffi::c_void;
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let operation = wide("open");
    let file: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `operation` e `file` são NUL-terminated e vivem até o retorno;
    // os demais ponteiros são nulos, como a API permite.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    let code = result as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!("falha ao abrir o visualizador (código {code})"))
    }
}

/// Chaves que o renderer pode gravar (espelho da allowlist F3 do main.js).
/// Sem esta guarda, um XSS no renderer poderia injetar caminhos/args arbitrários.
const ALLOWED_CONFIG: &[&str] = &[
    "language",
    "ui_scale",
    "card_scale",
    "accent",
    "default_wine_prefix_path",
    "steam_api_key",
    "steamgriddb_api_key",
    "hubcap_api_key",
    "realdebrid_token",
    "torbox_token",
    "alldebrid_token",
    "premiumize_token",
    "retroachievements_username",
    "retroachievements_token",
    "retroachievements_web_api_key",
    "slssteam_path",
    "profile",
    "steam_path",
    "theme",
    "console_wallpaper",
    "desktop_wallpaper",
    "accent_color",
    "bg_color",
    "font_size",
    "show_fps",
    "title",
    "bio",
    "avatar",
    "background",
    "hubcap_enabled",
    "hubcap_auto_connect",
    "region",
    "download_limit",
    "max_concurrent_downloads",
    "minimize_to_tray",
    "close_to_tray",
    "start_minimized",
    "launch_in_console_mode",
    "show_console_on_startup",
    "enable_controller_navigation",
    "controller_deadzone",
    "music_enabled",
    "music_volume",
    "music_auto_play",
    "system_theme",
    "notifications_enabled",
    "notification_volume",
    "trailer_auto",
    "youtube_cookies",
    "library_sidebar",
    "achievements_auto_capture",
    "theme_name",
    "content_font",
    "actions_font",
    "custom_css_path",
    "tiles_color",
    "always_titles",
    "no_click_outside",
    "no_smooth_scroll",
    "no_anim",
    "check_updates_on_start",
    "start_in_console_mode",
    "hide_changelog_on_start",
    "update_ja_avisado",
    "minimize_on_game_launch",
    "frameless_window",
    "disable_playtime_tracking",
    "discord_rich_presence",
    "discord_client_id",
    "download_cpu_cores",
    "default_install_path",
    "compatibility",
    "wine_arch",
    "wine_version",
    "steamcmd_path",
    "steam_auto_login",
    "steam_auto_launch",
    "epic_auto_login",
    "gog_auto_login",
    "sources",
];

const SEGREDOS: [&str; 9] = [
    "steam_api_key",
    "steamgriddb_api_key",
    "hubcap_api_key",
    "retroachievements_token",
    "retroachievements_web_api_key",
    "realdebrid_token",
    "torbox_token",
    "alldebrid_token",
    "premiumize_token",
];

fn mask(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() > 8 {
        let prefix: String = chars.iter().take(3).collect();
        let suffix: String = chars.iter().skip(chars.len() - 2).collect();
        format!("{prefix}•••{suffix}")
    } else {
        "•••".to_string()
    }
}

/// `config:get` nunca devolve segredo em claro.
pub fn redact_config(config: &Value) -> Value {
    let Some(object) = config.as_object() else {
        return config.clone();
    };
    let mut out = object.clone();
    for key in SEGREDOS {
        if let Some(Value::String(value)) = out.get(key) {
            if !value.is_empty() {
                out.insert(key.to_string(), Value::String(mask(value)));
            }
        }
    }
    Value::Object(out)
}

/// Aplica o patch do renderer sem apagar segredos mascarados.
fn prepare_patch(current: &Value, patch: &Value, channel: &str) -> Result<Value, IpcError> {
    let Some(object) = patch.as_object() else {
        return Err(IpcError::invalid(channel, "config:set espera um objeto"));
    };
    let mut next = Map::new();
    for (key, value) in object {
        match value {
            Value::Null => {
                next.insert(key.clone(), Value::Null);
            }
            Value::String(text) if text.is_empty() => {
                next.insert(key.clone(), Value::Null);
            }
            Value::String(text) if SEGREDOS.contains(&key.as_str()) => {
                let current_masked = current
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(mask);
                if current_masked.as_deref() == Some(text.as_str()) {
                    // Máscara devolvida intacta = "não mexi": mantém o valor real.
                    continue;
                }
                next.insert(key.clone(), value.clone());
            }
            _ => {
                next.insert(key.clone(), value.clone());
            }
        }
    }
    // Drift UI ↔ allowlist é descartado em silêncio, como no Electron.
    next.retain(|key, _| ALLOWED_CONFIG.contains(&key.as_str()));
    Ok(Value::Object(next))
}

/// Arquivo do snapshot de cache da loja.
fn store_cache_path(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join("store_cache.json")
}

/// Lê o snapshot em disco. Ausente ou corrompido vira `None` — cache perdido
/// não pode impedir o app de abrir.
fn read_store_cache(
    data_dir: &std::path::Path,
) -> Result<Option<arcadia_steamstore::store::StoreCacheSnapshot>, std::io::Error> {
    let path = store_cache_path(data_dir);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(serde_json::from_str(&raw).ok())
}

/// Grava o snapshot. Falha de escrita é silenciosa: cache é otimização.
fn write_store_cache(data_dir: &std::path::Path, client: &arcadia_steamstore::store::StoreClient) {
    let snapshot = client.cache_snapshot();
    let Ok(raw) = serde_json::to_string(&snapshot) else {
        return;
    };
    let _ = std::fs::write(store_cache_path(data_dir), raw);
}

fn json_array(value: Vec<Value>) -> Value {
    Value::Array(value)
}

fn store_library_change(
    state: &AppState,
    shell: &impl Shell,
    channel: &str,
    args: &[Value],
    account: Option<&str>,
) -> Value {
    let payload = args.first().unwrap_or(&Value::Null);
    let add = channel == "store:addToLibrary";
    let appid = if add {
        payload.get("appid")
    } else {
        Some(payload)
    }
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if !arcadia_steamstore::store::valid_appid(appid) || (add && title.is_empty()) {
        let error = if add {
            "appid ou título inválido"
        } else {
            "appid inválido"
        };
        return json!({ "ok": false, "error": error });
    }

    let result = persist_store_library_change(
        &state.data_dir,
        channel,
        account,
        appid,
        add.then_some(title),
        payload,
    );
    match result {
        Ok(games) => {
            shell.emit("library:changed", json!({ "source": "store" }));
            json!({ "ok": true, "games": games })
        }
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

fn persist_store_library_change(
    data_dir: &Path,
    channel: &str,
    account: Option<&str>,
    appid: &str,
    title: Option<&str>,
    payload: &Value,
) -> Result<Vec<Value>, String> {
    let _library_lock = arcadia_sync::library::lock_local_library();
    let scope = AccountScope::with_active(data_dir, account);
    let pending_path = scope.account_file("pending_games.json");
    // Materializa a posse legada antes de adicionar ou remover um jogo.
    let current_games = read_games(data_dir, account);
    let existing = read_pending_games(&pending_path, &SystemFs);
    let id = format!("steam:{appid}");
    let update = match title {
        Some(title) => add_pending_stub(
            &existing,
            current_games
                .iter()
                .any(|game| game.get("id").and_then(Value::as_str) == Some(id.as_str())),
            appid,
            title,
            payload.get("cover").and_then(Value::as_str),
            payload.get("hero").and_then(Value::as_str),
        ),
        None => remove_pending_stub(&existing, appid),
    };
    let owned_changed = if title.is_some() {
        arcadia_store::owned::owned_add(&scope, id.as_str())
    } else {
        arcadia_store::owned::owned_remove(&scope, id.as_str())
    }
    .map_err(|error| error.to_string())?;
    let restore_owned = || {
        if owned_changed {
            let restored = if title.is_some() {
                arcadia_store::owned::owned_remove(&scope, id.as_str())
            } else {
                arcadia_store::owned::owned_add(&scope, id.as_str())
            };
            if let Err(error) = restored {
                eprintln!("[library] não foi possível restaurar a posse: {error}");
            }
        }
    };
    if update.changed {
        if let Err(error) = write_json_object(&pending_path, &Value::Array(update.games), channel) {
            restore_owned();
            return Err(error.message);
        }
    }
    if !scope.is_guest() {
        if let Err(error) =
            arcadia_sync::library::record_steam_change(&scope.account_dir(), &id, title)
        {
            if update.changed {
                if let Err(error) =
                    write_json_object(&pending_path, &Value::Array(existing), channel)
                {
                    eprintln!(
                        "[library] não foi possível restaurar os jogos pendentes: {}",
                        error.message
                    );
                }
            }
            restore_owned();
            return Err(error.to_string());
        }
    }
    Ok(read_games(data_dir, account))
}

/// Roteia um canal. `args` é sempre o array de argumentos da chamada JS.
pub fn dispatch(
    state: &AppState,
    shell: &impl Shell,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    // `store:addToSteam` baixa o zip do Hubcap antes de gravar o .lua.
    if channel == "store:addToSteam" {
        return Ok(json!({
            "ok": false,
            "error": "store:addToSteam roda só no dispatcher assíncrono"
        }));
    }
    match channel {
        // ── Biblioteca e config ──────────────────────────────────────────
        "meta:rebuild" => {
            let _ = std::fs::remove_file(state.data_dir.join("meta_cache.json"));
            Ok(json_array(read_library_enriched(state)))
        }
        "library:refresh" => Ok(json_array(read_library_enriched(state))),
        "library:get" => Ok(json_array(read_library_enriched(state))),
        // Abre somente o log já existente; nunca cria arquivo.
        "gamelog:open" => Ok(game_log_service::open(state, shell, args.first())),
        "config:get" => Ok(redact_config(&read_config(&state.data_dir))),
        "config:set" => {
            let patch = args
                .first()
                .ok_or_else(|| IpcError::invalid(channel, "config:set sem payload"))?;
            let current = read_config(&state.data_dir);
            let patch = prepare_patch(&current, patch, channel)?;
            let next = write_config_patch(&state.data_dir, &patch)
                .map_err(|error| IpcError::new("io", error.to_string(), channel))?;
            // Idioma/hubcap/região afetam o cliente da loja e o cache em memória.
            *lock(&state.store) = None;
            // Tokens de debrid passam a valer no download sem reiniciar.
            state
                .downloads
                .set_debrid_configured(arcadia_catalog::hosters::has_debrid_configured(&next));
            Ok(json!({ "ok": true, "config": redact_config(&next) }))
        }

        // ── Settings por jogo / overrides / jogos custom ─────────────────
        "gamesettings:get" => {
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            let all = read_json_object(&game_settings_path(state, id));
            let settings = all.get(id).cloned().unwrap_or_else(|| json!({}));
            Ok(json!({
                "settings": settings,
                "defaultPrefix": if id.is_empty() { String::new() } else { game_default_prefix(state, id) }
            }))
        }
        "gamesettings:set" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let id = payload.get("id").and_then(Value::as_str).unwrap_or_default();
            if id.is_empty() {
                return Ok(json!({}));
            }
            let patch = payload.get("patch").and_then(Value::as_object);
            let path = game_settings_path(state, id);
            let mut all = read_json_object(&path);
            let mut entry = all
                .get(id)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(patch) = patch {
                for (key, value) in patch {
                    if ALLOWED_GAME_SETTINGS.contains(&key.as_str()) {
                        entry.insert(key.clone(), value.clone());
                    }
                }
            }
            let entry = Value::Object(entry);
            all.insert(id.to_string(), entry.clone());
            write_json_object(&path, &Value::Object(all), "gamesettings:set")?;
            Ok(entry)
        }
        "overrides:set" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let id = payload.get("id").and_then(Value::as_str).unwrap_or_default();
            if id.is_empty() {
                return Ok(json_array(read_games(
                    &state.data_dir,
                    state.account().as_deref(),
                )));
            }
            let path = account_file(
                &state.data_dir,
                state.account().as_deref(),
                "overrides.json",
            );
            let all = read_json_object(&path);
            let mut next = all
                .get(id)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(patch) = payload.get("patch").and_then(Value::as_object) {
                for (key, value) in patch {
                    if value.is_null() {
                        next.remove(key);
                    } else {
                        next.insert(key.clone(), value.clone());
                    }
                }
            }
            let mut all = all;
            if next.is_empty() {
                all.remove(id);
            } else {
                all.insert(id.to_string(), Value::Object(next));
            }
            write_json_object(&path, &Value::Object(all), "overrides:set")?;
            Ok(json_array(read_games(
                &state.data_dir,
                state.account().as_deref(),
            )))
        }
        "app:diagnostics" => Ok(diagnostics::collect(&state.data_dir, APP_VERSION)),
        "update:packaged:state" => {
            let estado = state.updater.state();
            Ok(serde_json::to_value(estado).unwrap_or_else(|_| json!({
                "canal": "sem_suporte",
                "suportado": false,
                "versaoAtual": APP_VERSION,
                "versaoNova": null,
                "tamanho": null,
                "fase": "ocioso",
                "progresso": 0,
                "erro": null,
                "erroDeFundo": false,
                "erroAcao": null,
                "jaAvisado": false,
                "jogoRodando": false
            })))
        }
        "update:state" => {
            let estado = state.updater.state();
            Ok(json!({
                "canal": estado.canal,
                "suportado": estado.suportado,
                "versao": APP_VERSION,
                "disponivel": estado.versao_nova.is_some()
            }))
        }
        "update:check" => {
            // Canal `fonte` (rodando do checkout) atualiza por git; os demais
            // passam pelo serviço empacotado.
            let resultado = state.updater.check(true);
            Ok(serde_json::to_value(resultado).unwrap_or_else(|_| json!({
                "ok": false, "disponivel": false, "erro": "resposta inválida"
            })))
        }
        "update:apply" => {
            let resultado = state.updater.install();
            Ok(serde_json::to_value(resultado).unwrap_or_else(|_| json!({
                "ok": false, "erro": "resposta inválida"
            })))
        }
        "update:packaged:check" => {
            let manual = args
                .first()
                .and_then(|value| value.get("manual"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let resultado = state.updater.check(manual);
            Ok(serde_json::to_value(resultado).unwrap_or_else(|_| json!({
                "ok": false, "disponivel": false, "motivo": "erro"
            })))
        }
        "update:packaged:download" => {
            let resultado = state.updater.download();
            Ok(serde_json::to_value(resultado).unwrap_or_else(|_| json!({
                "ok": false, "erro": "resposta inválida"
            })))
        }
        "update:packaged:install" => {
            let resultado = state.updater.install();
            Ok(serde_json::to_value(resultado).unwrap_or_else(|_| json!({
                "ok": false, "erro": "resposta inválida"
            })))
        }
        "update:packaged:jaAvisado" => {
            let versao = args
                .first()
                .and_then(|value| value.get("versao"))
                .and_then(Value::as_str);
            Ok(json!({ "ok": state.updater.mark_advised(versao) }))
        }
        "app:diagnostico" => {
            let read_state = |name: &str| {
                std::fs::read_to_string(
                    account_file(&state.data_dir, state.account().as_deref(), name),
                )
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .unwrap_or(Value::Null)
            };
            Ok(json!({
                "contaAtiva": state.account().unwrap_or_else(|| "guest (raiz)".to_string()),
                "dataDir": state.data_dir.to_string_lossy(),
                "sessionExiste": state.data_dir.join("session.json").exists(),
                "sync": {
                    "estado": read_state("sync_state.json"),
                    "fila": read_state("sync_queue.json")
                },
                "report": diagnostics::collect(&state.data_dir, APP_VERSION)
            }))
        }
        "trailer:path" => Ok(trailer_service::local_path_json(
            state,
            args.first().and_then(Value::as_str).unwrap_or_default(),
        )),
        "saves:list" => {
            let game_id = args.first().and_then(Value::as_str).unwrap_or_default();
            let service =
                arcadia_store::snapshots::SnapshotService::new(state.data_dir.join("snapshots"));
            Ok(service.list(game_id))
        }
        "saves:create" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let game_id = payload.get("gameId").and_then(Value::as_str).unwrap_or_default();
            let source = payload.get("sourceDir").and_then(Value::as_str).unwrap_or_default();
            let label = payload.get("label").and_then(Value::as_str).unwrap_or_default();
            let service =
                arcadia_store::snapshots::SnapshotService::new(state.data_dir.join("snapshots"));
            Ok(service.create(game_id, source, label))
        }
        "saves:restore" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let game_id = payload.get("gameId").and_then(Value::as_str).unwrap_or_default();
            let snapshot_id = payload
                .get("snapshotId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let target = payload.get("targetDir").and_then(Value::as_str).unwrap_or_default();
            let backup = payload
                .get("backup")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let service =
                arcadia_store::snapshots::SnapshotService::new(state.data_dir.join("snapshots"));
            Ok(service.restore(game_id, snapshot_id, target, backup))
        }
        "saves:delete" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let game_id = payload.get("gameId").and_then(Value::as_str).unwrap_or_default();
            let snapshot_id = payload
                .get("snapshotId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let service =
                arcadia_store::snapshots::SnapshotService::new(state.data_dir.join("snapshots"));
            Ok(service.remove(game_id, snapshot_id))
        }
        "steam:contaStatus" => {
            let auto = read_config(&state.data_dir)
                .get("achievements_auto_capture")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            Ok(steam_service::status(
                &state.data_dir,
                state.account().as_deref(),
                auto,
            ))
        }
        "steam:vincularConta" => Ok(steam_service::link_now(
            &state.data_dir,
            state.account().as_deref(),
        )),
        "steam:capturarAgora" => Ok(state.achievements_capture_now()),
        "achievements:schemas:load" => Ok(state.achievements_schemas_load()),
        "steam:horasTodas" => Ok(steam_service::hours_json()),
        "steam:horasDoJogo" => Ok(steam_service::game_hours_json(
            args.first().and_then(Value::as_str).unwrap_or_default(),
        )),
        "debrid:status" => {
            let Some(api) = state.api() else {
                return Ok(json!({ "ok": true, "configured": false }));
            };
            let client = DebridClient::new(Arc::new(CatalogFetcher::new(api.http().clone())));
            client.set_config_json(&read_config(&state.data_dir));
            Ok(json!({ "ok": true, "configured": client.configured() }))
        }
        "sources:list" => {
            let registry = state.source_registry(channel)?;
            Ok(json!({ "ok": true, "sources": registry.list() }))
        }
        "plugins:list" => Ok(state.with_plugins(channel, |registry| {
            serde_json::to_value(PluginIpc::new(registry).list())
                .unwrap_or_else(|_| json!({ "ok": false }))
        })?),
        "plugins:details" => Ok(state.with_plugins(channel, |registry| {
            serde_json::to_value(PluginIpc::new(registry).details())
                .unwrap_or_else(|_| json!({ "ok": false }))
        })?),
        "plugins:get" => {
            let value = args.first().cloned().unwrap_or(Value::Null);
            Ok(state.with_plugins(channel, |registry| {
                serde_json::to_value(PluginIpc::new(registry).get_value(&value))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "plugins:register" => {
            let value = args.first().cloned().unwrap_or(Value::Null);
            Ok(state.with_plugins(channel, |registry| {
                serde_json::to_value(PluginIpc::new(registry).register_value(&value))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "plugins:unregister" => {
            let value = args.first().cloned().unwrap_or(Value::Null);
            Ok(state.with_plugins(channel, |registry| {
                let id = plugin_id_from_ipc(&value);
                serde_json::to_value(registry.unregister(&id))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "plugins:enable" => {
            let value = args.first().cloned().unwrap_or(Value::Null);
            Ok(state.with_plugins(channel, |registry| {
                serde_json::to_value(PluginIpc::new(registry).enable_value(&value))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "plugins:disable" => {
            let value = args.first().cloned().unwrap_or(Value::Null);
            Ok(state.with_plugins(channel, |registry| {
                serde_json::to_value(PluginIpc::new(registry).disable_value(&value))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "plugins:verify" => {
            let value = args.first().cloned().unwrap_or(Value::Null);
            Ok(state.with_plugins(channel, |registry| {
                serde_json::to_value(PluginIpc::new(registry).verify_value(&value))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "plugins:install" | "plugins:remove" => {
            // Semântica idêntica ao Electron (plugins.js:install/remove):
            //   install  → só ATIVA depois de detectar o plugin no sistema.
            //              Não baixa nada. Falha com "not_detected" se o
            //              arquivo não estiver lá.
            //   remove   → só DESATIVA a flag. Nunca apaga o arquivo do
            //              usuário — ele foi colocado fora do Arcadia.
            //
            // `luatools-fixes` é exceção nos dois sentidos: é só uma flag
            // local (fixes do sistema), não um arquivo a detectar.
            let instalar = channel == "plugins:install";
            let id = plugin_id_from_ipc(&args.first().cloned().unwrap_or(Value::Null));
            let normalized = id.trim().to_lowercase();
            if normalized.is_empty() {
                return Ok(json!({ "ok": false, "error": "plugin desconhecido" }));
            }
            let eh_luatools = normalized == "luatools-fixes";
            Ok(state.with_plugins(channel, |registry| {
                // install exige detecção; remove só limpa a flag.
                let permitir_nao_detectado = eh_luatools || !instalar;
                let result = registry.set_enabled_with(&normalized, instalar, permitir_nao_detectado);
                serde_json::to_value(result).unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "retro:stats" => {
            let catalog = state.retro_catalog(channel)?;
            Ok(catalog.stats_envelope())
        }
        "retro:audit" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let catalog = state.retro_catalog(channel)?;
            Ok(catalog.audit(&payload))
        }
        "retro:libraryAdd" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let path = account_file(
                &state.data_dir,
                state.account().as_deref(),
                "custom_games.json",
            );
            Ok(serde_json::to_value(RetroLibrary::new(path).add(&payload))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "retro:libraryRemove" => {
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            let path = account_file(
                &state.data_dir,
                state.account().as_deref(),
                "custom_games.json",
            );
            Ok(serde_json::to_value(RetroLibrary::new(path).remove(id))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "emulators:list" => Ok(state.with_emulators(channel, |registry| registry.list_envelope())?),
        "emulators:detect" => Ok(state.with_emulators(channel, |registry| registry.detect())?),
        "emulators:profiles" => {
            Ok(state.with_emulators(channel, |registry| registry.profiles_envelope())?)
        }
        "emulators:profile:set" => {
            let value = args.first().cloned().unwrap_or_else(|| json!({}));
            Ok(state.with_emulators(channel, |registry| registry.set_profile(&value))?)
        }
        "emulators:profile:remove" => {
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            Ok(state.with_emulators(channel, |registry| registry.remove_profile(id))?)
        }
        "emulators:resolve" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let request = ResolveLaunchRequest {
                emulator_id: payload
                    .get("emulatorId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                rom_path: payload
                    .get("romPath")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                extra_args: payload.get("extraArgs").and_then(Value::as_array).map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                }),
                core_path: payload
                    .get("corePath")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                launch_mode: payload
                    .get("launchMode")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            };
            Ok(state.with_emulators(channel, |registry| {
                serde_json::to_value(registry.resolve_launch_typed(&request))
                    .unwrap_or_else(|_| json!({ "ok": false }))
            })?)
        }
        "emulators:status" => {
            let home = arcadia_store::paths::home_dir();
            Ok(state.with_emulators(channel, |registry| {
                arcadia_emulators::runtime::emulator_statuses(
                    registry,
                    &home,
                    std::path::Path::new("/proc"),
                )
            })?)
        }
        "emulators:roms" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            Ok(state.with_emulators(channel, |registry| {
                registry.scan_configured_roms(&payload)
            })?)
        }
        "emulators:roms:index" => {
            Ok(state.with_emulators(channel, |registry| registry.roms_value())?)
        }
        "store:libraries" => {
            let home = arcadia_store::paths::home_dir();
            Ok(serde_json::to_value(steam_libraries(&home, &SystemFs, None))
                .unwrap_or_else(|_| json!([])))
        }
        "store:installDir" => {
            let game = args.first().cloned().unwrap_or_else(|| json!({}));
            let id = game.get("id").and_then(Value::as_str).unwrap_or_default();
            let launcher = game
                .get("launcher")
                .and_then(Value::as_str)
                .unwrap_or("custom");
            let exe = game.get("exe").and_then(Value::as_str);
            let reference = GameRef {
                id: id.to_string(),
                launcher: launcher.to_string(),
                exe: exe.map(str::to_string),
            };
            let home = arcadia_store::paths::home_dir();
            let roots = steam_base_candidates(&home);
            let path = game_install_dir_or(
                &reference,
                &roots,
                None,
                exe,
                &SystemFs,
            );
            Ok(json!({ "path": path }))
        }
        "store:status" => {
            let home = arcadia_store::paths::home_dir();
            let roots = steam_base_candidates(&home);
            let base = find_steam_base(&roots, &SystemFs);
            let config = read_config(&state.data_dir);
            Ok(json!({
                "dotnet": false,
                "depotdownloader": false,
                "hubcap_key": config
                    .get("hubcap_api_key")
                    .and_then(Value::as_str)
                    .map(|key| !key.is_empty())
                    .unwrap_or(false),
                "slssteam": state.with_plugins(channel, |registry| registry.get("slssteam").is_some_and(|item|item.enabled))?,
                "luatools": state.with_plugins(channel, |registry| registry.get("luatools-fixes").is_some_and(|item|item.enabled))?,
                "steamDir": base
                    .map(|path| path.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                "adicionados": []
            }))
        }
        "store:removeFromSteam" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            let home = arcadia_store::paths::home_dir();
            let base = find_steam_base(&steam_base_candidates(&home), &SystemFs);
            Ok(serde_json::to_value(remove_from_steam(
                appid,
                base.as_deref(),
                &home,
                None,
                &SystemFs,
            ))
            .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "store:removeDownloaded" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            let home = arcadia_store::paths::home_dir();
            let libraries = steam_libraries(&home, &SystemFs, None);
            Ok(serde_json::to_value(remove_downloaded(
                appid,
                &libraries,
                &home,
                None,
                &SystemFs,
            ))
            .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "store:addToLibrary" | "store:removeFromLibrary" => Ok(store_library_change(
            state,
            shell,
            channel,
            &args,
            state.account().as_deref(),
        )),
        "retroachievements:status" => Ok(state.ra_session().status().to_value()),
        "retroachievements:logout" => {
            let session = state.ra_session();
            match session.logout() {
                Ok(()) => Ok(json!({ "ok": true })),
                Err(error) => Ok(error.to_value()),
            }
        }
        "fixes:status" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.status(appid)).unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:installed" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let appid = payload.get("appid").and_then(Value::as_str).unwrap_or_default();
            let install_path = payload
                .get("installPath")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if install_path.is_empty() {
                return Ok(json!({ "ok": true, "installed": false }));
            }
            if let Err(error) = fixes_service::require_install_path(&payload) {
                return Ok(error);
            }
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.installed(appid, Some(install_path)))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:launcherRedirect" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            if let Err(error) = fixes_service::require_install_path(&payload) {
                return Ok(error);
            }
            let install_path = payload
                .get("installPath")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.launcher_redirect(Some(install_path)))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:setRyuuAuth" => {
            let key = args.first().and_then(Value::as_str).unwrap_or_default();
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.set_ryuu_auth(key))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:ryuuAuthStatus" => {
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.ryuu_auth_status())
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:clearRyuuAuth" => {
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.clear_ryuu_auth())
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:cancel" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            if let Some(executors) = lock(&state.fixes_exec).clone() {
                executors.cancel();
            }
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.cancel(appid))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "fixes:unfix" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            if let Err(error) = fixes_service::require_install_path(&payload) {
                return Ok(error);
            }
            let appid = payload.get("appid").and_then(Value::as_str).unwrap_or_default();
            let install_path = payload
                .get("installPath")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let engine = fixes_service::empty_engine(state);
            Ok(serde_json::to_value(engine.unfix(appid, Some(install_path)))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "runner:legendary:status" => Ok(legendary_service::status(state)),
        "runner:legendary:setup" => Ok(legendary_service::setup_not_ported()),
        "wine:list" => Ok(wine_service::wine_list(state)),
        "test:toast" => {
            let platinum = args
                .first()
                .and_then(|value| value.get("platinum"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            state.emit_background(
                "achievement:unlocked",
                json!({
                    "appid": "0",
                    "apiname": "TEST_TOAST",
                    "title": if platinum { "Platina de teste" } else { "Conquista de teste" },
                    "desc": "Toque de conquista do Arcadia.",
                    "icon": "",
                    "percent": 100,
                    "unlock": chrono::Utc::now().timestamp(),
                    "done": if platinum { 10 } else { 1 },
                    "total": 10
                }),
            );
            Ok(json!({ "ok": true }))
        }
        "gamepadStatus" => {
            // Estado real: se o wrapper morreu, o `try_wait` colhe o zumbi e
            // devolve `running: false`. Antes este canal era um stub fixo.
            let mut guard = state.gamepad.lock().unwrap_or_else(|e| e.into_inner());
            let running = match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(_)) => {
                        *guard = None;
                        false
                    }
                    Ok(None) => true,
                    Err(_) => false,
                },
                None => false,
            };
            Ok(json!({
                "ok": true,
                "emulator": "uinput",
                "running": running
            }))
        }
        "integrations:status" => {
            let config = read_config(&state.data_dir);
            Ok(json!({
                "steam": config
                    .get("steam_api_key")
                    .and_then(Value::as_str)
                    .map(|value| !value.is_empty())
                    .unwrap_or(false),
                "slssteam": 0,
                "heroic": false
            }))
        }
        "app:diskSpace" => {
            let target = args
                .first()
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .unwrap_or_else(arcadia_store::paths::home_dir);
            let mut probe = target;
            while !probe.exists() {
                match probe.parent() {
                    Some(parent) if parent != probe => probe = parent.to_path_buf(),
                    _ => break,
                }
            }
            match (fs2::total_space(&probe), fs2::available_space(&probe)) {
                (Ok(total), Ok(free)) => Ok(json!({
                    "ok": true,
                    "total": total as f64 / 1024.0 / 1024.0 / 1024.0,
                    "free": free as f64 / 1024.0 / 1024.0 / 1024.0
                })),
                (Err(error), _) | (_, Err(error)) => {
                    Ok(json!({ "ok": false, "error": error.to_string() }))
                }
            }
        }
        "profile:stats" => {
            let games = read_library_enriched(state);
            let minutes: i64 = games
                .iter()
                .map(|game| {
                    game.get("playtime_minutes")
                        .and_then(Value::as_i64)
                        .unwrap_or(0)
                })
                .sum();
            Ok(json!({
                "jogos": games.len(),
                "playtime_hours": (minutes as f64 / 60.0).round() as i64
            }))
        }
        "customgame:add" => custom_game_add(state, args.first().cloned().unwrap_or_else(|| json!({}))),
        "customgame:update" => {
            custom_game_update(state, args.first().cloned().unwrap_or_else(|| json!({})))
        }

        // ── Janela e ciclo de vida ───────────────────────────────────────
        "win:minimize" => {
            shell.minimize();
            Ok(Value::Null)
        }
        "win:maximize" => {
            shell.toggle_maximize();
            Ok(Value::Null)
        }
        "win:close" => {
            shell.close();
            Ok(Value::Null)
        }
        "app:quit" => {
            shell.quit();
            Ok(Value::Null)
        }
        "app:focusState" => Ok(Value::Bool(shell.is_focused())),
        "app:setFullscreen" => {
            let on = args.first().and_then(Value::as_bool).unwrap_or(false);
            shell
                .set_fullscreen(on)
                .map_err(|error| IpcError::new("window", error, channel))?;
            Ok(json!({ "ok": true }))
        }
        "app:toggleFullscreen" => {
            shell
                .toggle_fullscreen()
                .map_err(|error| IpcError::new("window", error, channel))?;
            Ok(json!({ "ok": true }))
        }
        "app:setMode" => {
            let mode = args.first().and_then(Value::as_str).unwrap_or_default();
            if mode != "console" && mode != "desktop" {
                return Ok(json!({ "ok": false, "error": "modo inválido" }));
            }
            if let Ok(mut current) = state.mode.lock() {
                *current = mode.to_string();
            }
            std::env::set_var("ARCADIA_MODE", mode);
            shell
                .set_fullscreen(mode == "console")
                .map_err(|error| IpcError::new("window", error, channel))?;
            Ok(json!({ "ok": true }))
        }
        "app:enterConsole" => {
            if let Ok(mut current) = state.mode.lock() {
                *current = "console".to_string();
            }
            shell
                .set_fullscreen(true)
                .map_err(|error| IpcError::new("window", error, channel))?;
            Ok(json!({ "ok": true }))
        }

        // ── Boot ─────────────────────────────────────────────────────────
        "boot:video" => match shell.boot_video() {
            Some(bytes) => Ok(json!({
                "ok": true,
                "mime": "video/mp4",
                "data": bytes,
                "codecs": ["avc1.42E01E", "avc1.640028", "avc1.4D401E"]
            })),
            None => Ok(json!({ "ok": false })),
        },

        // ── Leituras de boot com estado vazio seguro ─────────────────────
        "account:status" => Ok(json!({ "session": null, "error": null })),
        "dm:queue" => Ok(state.downloads.dm_queue()),
        "torrent:list" => Ok(state.downloads.torrent_list()),
        "sync:state" => Ok(json!({
            "lastPullAt": null,
            "lastSyncAt": null,
            "lastError": null,
            "queueLen": 0
        })),

        // ── Downloads / torrents / instaladores ──────────────────────────
        other
            if other.starts_with("dm:")
                || other.starts_with("torrent:")
                || matches!(
                    other,
                    "store:install" | "store:ensureDotnet" | "store:ensureDepotDownloader"
                ) =>
        {
            state
                .downloads
                .handle(other, &args)
                .map(Ok)
                .unwrap_or_else(|| Err(IpcError::not_ported(other)))
        }

        // ── Ainda não portado ────────────────────────────────────────────
        other if channels::INVOKE_CHANNELS.contains(&other) => Err(IpcError::not_ported(other)),
        other => Err(IpcError::unknown(other)),
    }
}

/// Roteia os canais que precisam de rede/sessão. Os demais caem no dispatcher
/// síncrono local, mantendo a mesma superfície de 202 canais.
pub async fn dispatch_async(
    state: &AppState,
    shell: &impl Shell,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let started = std::time::Instant::now();
    let result = dispatch_async_inner(state, shell, channel, args).await;
    let elapsed = started.elapsed().as_millis();
    if let Ok(path) = std::env::var("ARCADIA_IPC_LOG") {
        use std::io::Write;
        static LOG_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
        let _guard = LOG_LOCK
            .get_or_init(|| std::sync::Mutex::new(()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let outcome = match &result {
                Ok(value) => {
                    let text = value.to_string();
                    let head: String = text.chars().take(160).collect();
                    format!("ok {head}")
                }
                Err(error) => format!("err {}", error.code),
            };
            let _ = writeln!(file, "{channel} +{elapsed}ms -> {outcome}");
        }
    }
    result
}

async fn dispatch_async_inner(
    state: &AppState,
    shell: &impl Shell,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    // Garante a sessão restaurada antes de qualquer leitura escopada por conta
    // (o boot do renderer pede account:status e library:get em paralelo).
    state.ensure_boot_session().await;
    if channel == "store:addToSteam" {
        return add_to_steam_async(state, channel, &args).await;
    }

    match channel {
        "store:addToLibrary" | "store:removeFromLibrary" => {
            let account = state.account();
            let result = store_library_change(state, shell, channel, &args, account.as_deref());
            if result["ok"] == true {
                if let Ok(engine) = state.sync_engine(channel) {
                    if engine.scope().active() == account.as_deref() {
                        tokio::spawn(async move {
                            if let Err(error) = engine.send_library_changes().await {
                                eprintln!("[library] sincronização pendente: {error}");
                            }
                        });
                    }
                }
            }
            Ok(result)
        }
        "achievements:get" => {
            let raw = args.first().and_then(Value::as_str).unwrap_or_default();
            Ok(achievements_service::get(state, raw).await)
        }
        "account:status" => {
            let session = state.current_session();
            Ok(json!({
                "session": session.as_ref().map(safe_session_value),
                "error": null
            }))
        }
        "account:signIn" => account_sign_in(state, channel, args).await,
        "account:signUp" => account_sign_up(state, channel, args).await,
        "account:signOut" => account_sign_out(state, channel).await,
        "account:profile" => account_profile(state, channel).await,
        "account:updateProfile" => account_update_profile(state, channel, args).await,
        "account:setAvatarBytes" => account_set_avatar_bytes(state, channel, args).await,
        "account:setAvatar" => account_set_avatar_path(state, channel, args).await,
        "account:setBackground" => account_set_background(state, channel, args).await,
        "art:download" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let id = payload.get("id").and_then(Value::as_str).unwrap_or_default();
            let kind = payload.get("kind").and_then(Value::as_str).unwrap_or_default();
            let url = payload.get("url").and_then(Value::as_str).unwrap_or_default();
            if id.is_empty() || !matches!(kind, "cover" | "hero" | "logo" | "icon") {
                return Ok(json!({ "ok": false, "error": "pedido_invalido" }));
            }
            if !url.starts_with("https://") {
                return Ok(json!({ "ok": false, "error": "url rejeitada" }));
            }
            let Some(api) = state.api() else {
                return Ok(json!({ "ok": false, "error": "api_indisponivel" }));
            };
            let fetcher = arcadia_media::http::HttpClientFetcher::new(api.http().clone());
            let directory = arcadia_media::art::art_dir(&state.data_dir);
            if let Err(error) = std::fs::create_dir_all(&directory) {
                return Ok(json!({ "ok": false, "error": error.to_string() }));
            }
            let base = directory.join(format!(
                "{}-{}-{}",
                arcadia_media::art::safe_id(id),
                kind,
                chrono::Utc::now().timestamp_millis()
            ));
            match arcadia_media::art::download_to(&fetcher, url, &base).await {
                Ok(downloaded) => {
                    // Remove a arte anterior SÓ se ela vive em art/.
                    let overrides = media_service::manual_overrides_public(state);
                    if let Some(previous) = overrides
                        .get(id)
                        .and_then(Value::as_object)
                        .and_then(|entry| entry.get(kind))
                        .and_then(Value::as_str)
                    {
                        if let Some(old) =
                            arcadia_media::art::art_to_delete_in(previous, &directory)
                        {
                            let _ = std::fs::remove_file(old);
                        }
                    }
                    Ok(json!({ "ok": true, "path": downloaded.path.to_string_lossy() }))
                }
                Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
            }
        }
        "runner:legendary:library" => Ok(legendary_service::library(state).await),
        "fixes:apply" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let appid = steam_service::normalize_appid(
                payload.get("appid").and_then(Value::as_str).unwrap_or_default(),
            );
            let url = payload.get("url").and_then(Value::as_str).unwrap_or_default();
            let install_path = payload
                .get("installPath")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if appid.is_empty() || url.is_empty() || install_path.is_empty() {
                return Ok(json!({ "ok": false, "error": "missing_args" }));
            }
            if let Err(error) = fixes_service::require_install_path(&payload) {
                return Ok(error);
            }
            if !(url.starts_with("https://") || url.starts_with("magnet:")) {
                return Ok(json!({ "ok": false, "error": "url rejeitada" }));
            }
            let fix_type = payload
                .get("type")
                .and_then(Value::as_str)
                .and_then(FixType::parse)
                .unwrap_or_default();
            let request = ApplyRequest {
                appid: appid.clone(),
                fix_type,
                url: url.to_string(),
                install_path: install_path.to_string(),
            };
            let Some(catalog) = fixes_service::catalog(state).await else {
                return Ok(json!({ "ok": false, "error": "catalogo_indisponivel" }));
            };
            let engine = fixes_service::engine(state, catalog);
            let executors = FixExecutors::production(&fixes_service::roots(state));
            *lock(&state.fixes_exec) = Some(executors.clone());
            let result = tokio::task::spawn_blocking(move || {
                let response = executors.apply(&engine, &request);
                serde_json::to_value(response).unwrap_or_else(|_| json!({ "ok": false }))
            })
            .await
            .unwrap_or_else(|error| json!({ "ok": false, "error": error.to_string() }));
            Ok(result)
        }
        "fixes:check" => {
            let appid = steam_service::normalize_appid(
                args.first().and_then(Value::as_str).unwrap_or_default(),
            );
            if appid.is_empty() {
                return Ok(json!({ "ok": false }));
            }
            let Some(catalog) = fixes_service::catalog(state).await else {
                return Ok(json!({ "ok": false, "error": "catalogo_indisponivel" }));
            };
            let engine = fixes_service::engine(state, catalog);
            Ok(serde_json::to_value(engine.check(&appid))
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "retroachievements:login" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let username = payload
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let password = payload
                .get("password")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match state.ra_session().login(username, password).await {
                Ok(login) => Ok(json!({ "ok": true, "username": login.username, "score": login.score })),
                Err(error) => Ok(error.to_value()),
            }
        }
        "retroachievements:setApiKey" => {
            let key = args.first().and_then(Value::as_str).unwrap_or_default();
            match state.ra_session().set_api_key(key).await {
                Ok(()) => Ok(json!({ "ok": true })),
                Err(error) => Ok(error.to_value()),
            }
        }
        "retroachievements:gameProgress" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let system = payload
                .get("systemId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match state.ra_session().game_progress(title, system).await {
                Ok(Some(progress)) => Ok(json!({
                    "ok": true,
                    "game": progress.game,
                    "achievements": progress.achievements
                })),
                Ok(None) => Ok(json!({ "ok": true, "game": null, "achievements": [] })),
                Err(error) => Ok(error.to_value()),
            }
        }
        "retroachievements:applyToEmulator" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let emulator_id = payload
                .get("emulatorId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let session = state.ra_session();
            let Some(credentials) = session.credentials() else {
                return Ok(json!({ "ok": false, "error": "nao_logado" }));
            };
            let options = arcadia_emulators::ra_config::RaConfigOptions::new(
                credentials.username,
                credentials.token,
            );
            let result = arcadia_emulators::ra_config::configure_emulator_credentials(
                emulator_id,
                &options,
                &arcadia_emulators::fs::SystemFs,
                &arcadia_emulators::fs::SystemClock,
            );
            match result {
                Ok(value) => Ok(serde_json::to_value(value)
                    .unwrap_or_else(|_| json!({ "ok": true }))),
                Err(error) => Ok(json!({ "ok": false, "error": error })),
            }
        }
        "avatar:load" => {
            let url = args.first().and_then(Value::as_str).unwrap_or_default();
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return Ok(json!({ "ok": false }));
            }
            let client = reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(10))
                .build();
            let Ok(client) = client else {
                return Ok(json!({ "ok": false }));
            };
            let response = match client
                .get(url)
                .header(reqwest::header::ACCEPT, "image/*")
                .send()
                .await
            {
                Ok(response) => response,
                Err(error) => return Ok(json!({ "ok": false, "error": error.to_string() })),
            };
            if !response.status().is_success() {
                return Ok(json!({ "ok": false, "error": format!("HTTP {}", response.status()) }));
            }
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.split(';').next().unwrap_or("image/gif").to_string())
                .unwrap_or_else(|| "image/gif".to_string());
            let bytes = match response.bytes().await {
                Ok(bytes) => bytes,
                Err(error) => return Ok(json!({ "ok": false, "error": error.to_string() })),
            };
            if bytes.len() > 5 * 1024 * 1024 {
                return Ok(json!({ "ok": false, "error": "avatar_grande" }));
            }
            use base64::Engine;
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            Ok(json!({ "ok": true, "src": format!("data:{content_type};base64,{encoded}") }))
        }
        "store:search" => {
            let query = args.first().and_then(Value::as_str).unwrap_or_default();
            let client = state.store_client(channel)?;
            Ok(serde_json::to_value(client.search(query).await)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "store:suggest" => {
            let query = args.first().and_then(Value::as_str).unwrap_or_default();
            let client = state.store_client(channel)?;
            Ok(serde_json::to_value(client.suggest(query).await)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "store:recent" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let lista = payload.get("lista").and_then(Value::as_str);
            let limit = payload
                .get("limite")
                .and_then(Value::as_f64)
                .filter(|value| *value > 0.0)
                .map(|value| value as usize)
                .unwrap_or(40);
            let offset = payload
                .get("offset")
                .and_then(Value::as_f64)
                .filter(|value| *value >= 0.0)
                .map(|value| value as usize)
                .unwrap_or(0);
            let client = state.store_client(channel)?;
            let response = client.recent(lista, limit, offset).await;
            // Persiste o cache para o próximo boot abrir a Home sem rede.
            // A gravação é síncrona e custa ~200 ms de I/O: feita depois da
            // resposta estar pronta, fora do caminho que a UI espera.
            write_store_cache(&state.data_dir, &client);
            Ok(serde_json::to_value(response).unwrap_or_else(|_| json!({ "ok": false })))
        }
        "store:warm" => {
            let client = state.store_client(channel)?;
            let result = client.warm().await;
            // O warm é o momento ideal para gravar: os caches das duas telas
            // (Início e Loja) acabaram de ser populados.
            write_store_cache(&state.data_dir, &client);
            match result {
                Ok(()) => Ok(json!({ "ok": true })),
                Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
            }
        }
        "store:hubcapStats" => {
            let key = args.first().and_then(Value::as_str).unwrap_or_default();
            let client = state.store_client(channel)?;
            Ok(serde_json::to_value(client.hubcap_stats(key).await)
                .unwrap_or_else(|_| json!({ "ok": false, "error": "unreachable" })))
        }
        "store:validarChaveHubcap" => {
            let key = args.first().and_then(Value::as_str).unwrap_or_default();
            let client = state.store_client(channel)?;
            Ok(serde_json::to_value(client.validate_hubcap_key(key).await)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "store:installInfo" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            if !arcadia_steamstore::store::valid_appid(appid) {
                return Ok(json!({ "ok": false, "error": "appid inválido" }));
            }
            let store = state.store_client(channel)?;
            let archive = match store.hubcap_install_manifest(appid).await {
                Ok(Some(archive)) => archive,
                Ok(None) => return Ok(json!({ "ok": false, "error": "nenhum provedor disponível" })),
                Err(error) => return Ok(json!({ "ok": false, "error": error.to_string() })),
            };
            let out = state.data_dir.join("bin").join("tmp").join(format!("manifest_{appid}"));
            let provider = match tokio::task::spawn_blocking(move || -> Result<_, String> {
                std::fs::create_dir_all(&out).map_err(|error| error.to_string())?;
                for (name, bytes) in archive.files {
                    std::fs::write(out.join(name), bytes).map_err(|error| error.to_string())?;
                }
                Ok(archive.provider)
            }).await {
                Ok(Ok(provider)) => provider,
                Ok(Err(error)) => return Ok(json!({ "ok": false, "error": error })),
                Err(error) => return Ok(json!({ "ok": false, "error": error.to_string() })),
            };
            let api = state.api().ok_or_else(|| {
                IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
            })?;
            let fetcher: Arc<dyn arcadia_catalog::http::Fetcher> =
                Arc::new(CatalogFetcher::new(api.http().clone()));
            let client = DepotClient::new(fetcher);
            Ok(serde_json::to_value(client.install_info(appid, &[provider]).await)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "retro:list" => {
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let catalog = state.retro_server_catalog(channel)?;
            Ok(catalog.list(&payload).await)
        }
        // Prepara as capas de vários jogos de uma vez e devolve `id -> caminho`.
        //
        // O caminho é o arquivo reduzido em disco. A UI o converte com
        // `convertFileSrc` para uma URL do protocolo de asset do Tauri, que o
        // WebKit trata como imagem normal: cacheia o bitmap e o libera junto
        // com o componente.
        //
        // Data URI foi tentado antes e saiu: sem URL não há cache, e cada
        // visita recriava ~25 MB de bitmap por página.
        "retro:covers" => {
            let itens: Vec<(String, String)> = args
                .first()
                .and_then(|valor| valor.get("urls"))
                .and_then(Value::as_array)
                .map(|urls| {
                    urls.iter()
                        .take(64)
                        .filter_map(|item| {
                            let url = item.get("url").and_then(Value::as_str)?;
                            let id = item.get("id").and_then(Value::as_str)?;
                            Some((id.to_string(), url.to_string()))
                        })
                        .collect()
                })
                .unwrap_or_default();

            // Concorrência limitada: serial levava 89 s para 24 capas (medido);
            // 6 em paralelo cabe na banda doméstica sem afogar a rede que a UI
            // também usa.
            use futures_util::stream::{self, StreamExt};
            let baixadas: Vec<(String, Option<std::path::PathBuf>)> = stream::iter(itens)
                .map(|(id, url)| async move {
                    let caminho = state.covers.obter(&url).await;
                    (id, caminho)
                })
                .buffer_unordered(6)
                .collect()
                .await;

            let mut saida = serde_json::Map::new();
            for (id, caminho) in baixadas {
                let Some(caminho) = caminho else {
                    continue;
                };
                // Caminho absoluto; a UI chama `convertFileSrc` nele.
                saida.insert(
                    id,
                    Value::String(caminho.to_string_lossy().into_owned()),
                );
            }
            Ok(json!({ "ok": true, "covers": saida }))
        }
        "retro:game" => {
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            let catalog = state.retro_server_catalog(channel)?;
            Ok(catalog.get_game(id).await)
        }
        "retro:offer" => {
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            let catalog = state.retro_server_catalog(channel)?;
            Ok(catalog.get_offer(id).await)
        }
        "retro:migrate" => {
            let catalog = state.retro_server_catalog(channel)?;
            Ok(catalog.migrate_from_v1().await.map_or_else(
                || json!({"ok": true, "result": null}),
                |result| json!({"ok": true, "result": result}),
            ))
        }
        "sources:add" => {
            let registry = state.source_registry(channel)?;
            let url = args.first().and_then(Value::as_str).unwrap_or_default();
            // O segundo argumento opcional é o JSON selecionado pelo usuário
            // quando a URL exige verificação no navegador. Sem ele, baixa normalmente.
            let result = match args.get(1) {
                Some(data) => registry.import_source(url, data),
                None => registry.add_source(url).await,
            };
            if result.ok {
                push_sources_to_account(state, channel).await;
            }
            Ok(serde_json::to_value(result)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "sources:remove" => {
            let registry = state.source_registry(channel)?;
            let id = args.first().and_then(Value::as_str).unwrap_or_default();
            let result = registry.remove_source(id);
            if result.ok {
                push_sources_to_account(state, channel).await;
            }
            Ok(serde_json::to_value(result)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "sources:sync" => {
            let registry = state.source_registry(channel)?;
            Ok(serde_json::to_value(registry.sync_sources().await)
                .unwrap_or_else(|_| json!({ "ok": false, "results": [] })))
        }
        "sources:search" => {
            let registry = state.source_registry(channel)?;
            let payload = args.first().cloned().unwrap_or_else(|| json!({}));
            let query = payload.get("query").and_then(Value::as_str).unwrap_or_default();
            if payload.get("downloadable").and_then(Value::as_bool) == Some(true) {
                let offers = if payload.get("cachedOnly").and_then(Value::as_bool) == Some(true) {
                    registry.cached_download_offers(query).await
                } else {
                    registry.download_offers(query).await
                };
                return Ok(json!({
                    "ok": true,
                    "offers": offers.offers,
                    "unavailable_sources": offers.unavailable_sources,
                }));
            }
            let limit = payload
                .get("limit")
                .and_then(Value::as_f64)
                .filter(|value| *value > 0.0)
                .map(|value| value as usize)
                .unwrap_or(40);
            Ok(json!({
                "ok": true,
                "results": registry.search(query, limit).await
            }))
        }
        "sources:game" => {
            let registry = state.source_registry(channel)?;
            let reference = args.first().and_then(Value::as_str).unwrap_or_default();
            Ok(serde_json::to_value(registry.get_game(reference).await)
                .unwrap_or_else(|_| json!({ "ok": false })))
        }
        "game:sysinfo" => {
            let game = args.first().cloned().unwrap_or_else(|| json!({}));
            // A chave é o id do jogo — estável e já no payload. Um clique
            // repetido no mesmo jogo responde em memória em vez de gastar as
            // duas idas à rede (`store.suggest` + catálogo) que custavam
            // 1,4–2,2 s medidas.
            let chave = game
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if chave.is_empty() {
                let store = state.store_client(channel).ok();
                return Ok(catalog_service::game_sysinfo(state, store.as_deref(), &game).await);
            }
            if let Some(cacheado) = state.sysinfo.get(&chave) {
                return Ok(cacheado);
            }
            let _request = state.sysinfo.lock_request(&chave).await;
            if let Some(cacheado) = state.sysinfo.get(&chave) {
                return Ok(cacheado);
            }
            let root = state.data_dir.join("cache/game-sysinfo");
            if let Some(value) = sysinfo_cache::SysinfoCache::read_disk(root.clone(), chave.clone()).await {
                state.sysinfo.put(chave, value.clone());
                return Ok(value);
            }
            let store = state.store_client(channel).ok();
            let resposta = catalog_service::game_sysinfo(state, store.as_deref(), &game).await;
            state.sysinfo.put(chave.clone(), resposta.clone());
            tokio::spawn(sysinfo_cache::SysinfoCache::write_disk(root, chave, resposta.clone()));
            Ok(resposta)
        }
        "game:stats" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            // Mesmo cache do `game:sysinfo`: o handler faz DUAS idas à rede em
            // série (`/catalog/v1/stats` + `/catalog/v1/reviews`) e mediu
            // 1.483 ms de média em 12 chamadas — o maior gargalo restante na
            // página do jogo. A chave leva o prefixo porque o cache é o mesmo
            // mapa de `game:sysinfo`; sem ele um appid colidiria entre os dois.
            let chave = format!("stats:{appid}");
            if appid.trim().is_empty() {
                return Ok(catalog_service::game_stats(state, appid).await);
            }
            if let Some(cacheado) = state.sysinfo.get(&chave) {
                return Ok(cacheado);
            }
            let resposta = catalog_service::game_stats(state, appid).await;
            state.sysinfo.put(chave, resposta.clone());
            Ok(resposta)
        }
        "game:protondb" => {
            let appid = args.first().and_then(Value::as_str).unwrap_or_default();
            // Protondb é dado público por appid (relatos de compatibilidade):
            // igual para todo usuário, muda quando a comunidade reporta.
            // Medido: 348 ms de média. `achievements:get` NÃO entra aqui —
            // conquistas desbloqueadas são por conta, e cachear misturaria o
            // progresso de um usuário com o de outro.
            let chave = format!("protondb:{appid}");
            if appid.trim().is_empty() {
                return Ok(json!({ "ok": true, "info": protondb::info(appid).await }));
            }
            if let Some(cacheado) = state.sysinfo.get(&chave) {
                return Ok(cacheado);
            }
            let resposta = json!({
                "ok": true,
                "info": protondb::info(appid).await
            });
            state.sysinfo.put(chave, resposta.clone());
            Ok(resposta)
        }
        "trailer:search" => Ok(trailer_service::search(state, &args).await),
        "trailer:streamUrl" => Ok(trailer_service::stream_url(state, &args).await),
        "trailer:downloadUrl" => Ok(trailer_service::download_url(state, shell, &args).await),
        "trailer:localData" => Ok(trailer_service::local_data(state, &args)),
        "trailer:download" => Ok(trailer_service::download(state, &args).await),
        "trailer:downloadAll" => Ok(trailer_service::download_all(state).await),
        "meta:art" => Ok(media_service::meta_art(state, &args).await),
        "meta:text" => Ok(media_service::meta_text(state, &args).await),
        "arte:quadrada" => Ok(media_service::square_art(state, &args).await),
        "arte:logo" => Ok(media_service::logo_auto(state, &args).await),
        "hltb:get" => {
            let title = args.first().and_then(Value::as_str).unwrap_or_default();
            if title.trim().is_empty() {
                return Ok(Value::Null);
            }
            let Some(api) = state.api() else {
                return Ok(Value::Null);
            };
            let fetcher: Arc<dyn Fetcher> =
                Arc::new(HttpClientFetcher::new(api.http().clone()));
            let client = HltbClient::new(fetcher);
            Ok(client
                .search(title)
                .await
                .and_then(|times| serde_json::to_value(times).ok())
                .unwrap_or(Value::Null))
        }
        "news:get" => Ok(Value::Array(state.news.get(40).await)),
        "news:game" => {
            let appid = steam_service::normalize_appid(
                args.first().and_then(Value::as_str).unwrap_or_default(),
            );
            if appid.is_empty() {
                return Ok(json!([]));
            }
            let Some(api) = state.api() else {
                return Ok(json!([]));
            };
            let client = arcadia_steam::news::NewsClient::new(api.http().clone());
            let items = client.game_news(&appid).await;
            Ok(serde_json::to_value(items).unwrap_or_else(|_| json!([])))
        }
        "friends:search"
        | "friends:send"
        | "friends:accept"
        | "friends:cancel"
        | "friends:list"
        | "friends:achievements"
        | "friends:profile"
        | "friends:remove" => Ok(friends_channel(state, channel, args).await),
        "community:reviews"
        | "community:review:create"
        | "community:review:update"
        | "community:review:remove"
        | "community:review:report"
        | "community:collections"
        | "community:collection:get"
        | "community:collection:create"
        | "community:collection:update"
        | "community:collection:remove"
        | "community:collection:item:add"
        | "community:collection:item:replace"
        | "community:collection:item:remove"
        | "community:collection:report" => Ok(community_channel(state, channel, args).await),
        "game:launch" => {
            let payload = args.first().cloned().unwrap_or(Value::Null);
            let resultado =
                state
                    .launch
                    .launch(&state.data_dir, state.account().as_deref(), &payload);
            // Presença só entra se o launch deu certo. Falha de Discord nunca
            // afeta o resultado do launch. O título sai da biblioteca pelo
            // `gameId`, igual ao Electron (`lib?.title || gameId`).
            if resultado.get("ok").and_then(Value::as_bool) == Some(true) {
                let game_id = payload
                    .get("gameId")
                    .or_else(|| payload.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let biblioteca = read_games(&state.data_dir, state.account().as_deref());
                let jogo = biblioteca
                    .iter()
                    .find(|jogo| {
                        jogo.get("id").and_then(Value::as_str) == Some(game_id)
                    });
                let titulo = jogo
                    .and_then(|jogo| jogo.get("title"))
                    .and_then(Value::as_str)
                    .filter(|titulo| !titulo.is_empty())
                    .unwrap_or(game_id);
                let launcher = jogo
                    .and_then(|jogo| jogo.get("launcher"))
                    .and_then(Value::as_str)
                    .unwrap_or("jogo");
                state.discord.set_game(titulo, launcher);
            }
            Ok(resultado)
        }
        "game:close" => {
            let resultado = state.launch.close();
            state.discord.clear();
            Ok(resultado)
        }
        "sync:state" => Ok(match state.sync_engine(channel) {
            Ok(engine) => sync_state_json(&engine.state()),
            Err(_) => sync_state_json(&SyncState::default()),
        }),
        "sync:now" => run_sync(state, shell, channel, SyncMode::Now).await,
        "sync:full" => run_sync(state, shell, channel, SyncMode::All).await,
        "sync:all" => sync_all_local(state, shell, channel).await,
        "sync:deleteAchievement" => sync_delete_achievement(state, channel, args).await,
        _ => dispatch(state, shell, channel, args),
    }
}

#[derive(Clone, Copy)]
enum SyncMode {
    Now,
    All,
}

fn sync_state_json(state: &SyncState) -> Value {
    json!({
        "lastPullAt": state.last_pull_at,
        "lastSyncAt": state.last_sync_at,
        "lastError": state.last_error,
        "queueLen": state.queue_len
    })
}

fn sync_error_json(error: &SyncError) -> Value {
    json!({
        "ok": false,
        "error": error.code(),
        "retryable": error.is_retryable()
    })
}

fn sync_report_json(report: &SyncReport) -> Value {
    json!({
        "ok": true,
        "pushed": report.achievements_pushed,
        "pulled": report.achievements_pulled,
        "libraryPulled": report.library_pulled,
        "libraryPushed": report.library_pushed,
        "sourcesPulled": report.sources_pulled,
        "full": report.full
    })
}

fn emit_sync_state(shell: &impl Shell, engine: &SyncEngine) {
    shell.emit("sync:state", sync_state_json(&engine.state()));
}

async fn run_sync(
    state: &AppState,
    shell: &impl Shell,
    channel: &str,
    mode: SyncMode,
) -> Result<Value, IpcError> {
    let engine = match state.sync_engine(channel) {
        Ok(engine) => engine,
        Err(_) => return Ok(json!({ "ok": false, "error": "nao_logado", "retryable": false })),
    };
    let result = match mode {
        SyncMode::Now => engine.sync_now().await,
        SyncMode::All => engine.sync_all().await,
    };
    emit_sync_state(shell, &engine);
    match result {
        Ok(report) => {
            if report.library_changed {
                shell.emit("library:changed", json!({ "source": "biblioteca" }));
            }
            Ok(sync_report_json(&report))
        }
        Err(error) => Ok(sync_error_json(&error)),
    }
}

async fn sync_all_local(
    state: &AppState,
    shell: &impl Shell,
    channel: &str,
) -> Result<Value, IpcError> {
    let engine = match state.sync_engine(channel) {
        Ok(engine) => engine,
        Err(_) => return Ok(json!({ "ok": false, "error": "nao_logado", "retryable": false })),
    };
    let result = engine.push_achievements_all().await;
    emit_sync_state(shell, &engine);
    match result {
        Ok(outcome) => Ok(json!({ "ok": true, "pushed": outcome.pushed, "synced": outcome.pushed })),
        Err(error) => Ok(sync_error_json(&error)),
    }
}

/// Biblioteca local + playtime da Steam (local e espelho do servidor).
pub fn read_cached_retro_page(data_dir: &Path, params: &Value) -> Option<Value> {
    read_cached_retro(data_dir, &RetroServerCatalog::list_path(params))
}

pub fn read_cached_retro_game(data_dir: &Path, id: &str) -> Option<Value> {
    read_cached_retro(data_dir, &RetroServerCatalog::game_path(id))
}

fn read_cached_retro(data_dir: &Path, route: &str) -> Option<Value> {
    let path = arcadia_catalog::catalog::catalog_mirror_path(data_dir, route);
    // Há espelhos com várias páginas e detalhes. Leia só a chave solicitada.
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn read_library_enriched(state: &AppState) -> Vec<Value> {
    read_library_enriched_from(state, &arcadia_store::paths::home_dir())
}

/// Mesma leitura de `library:get`, com a raiz do usuário injetada para testes
/// herméticos da descoberta Steam.
fn read_library_enriched_from(state: &AppState, home: &Path) -> Vec<Value> {
    let mut games = read_games(&state.data_dir, state.account().as_deref());
    let steam = steam_service::hours_by_appid()
        .map(|(hours, _)| hours)
        .unwrap_or_default();
    let mut remote: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    let sync_path = account_file(
        &state.data_dir,
        state.account().as_deref(),
        "sync_state.json",
    );
    if let Ok(raw) = std::fs::read_to_string(sync_path) {
        if let Ok(Value::Object(state_doc)) = serde_json::from_str::<Value>(&raw) {
            if let Some(Value::Array(rows)) = state_doc.get("steamPlaytime") {
                for row in rows {
                    let appid = row.get("appid").and_then(Value::as_str).unwrap_or_default();
                    let minutes = row.get("minutes").and_then(Value::as_i64).unwrap_or(0);
                    if !appid.is_empty() && minutes > 0 {
                        *remote.entry(appid.to_string()).or_insert(0) += minutes;
                    }
                }
            }
        }
    }
    for game in games.iter_mut() {
        let Some(id) = game.get("id").and_then(Value::as_str) else {
            continue;
        };
        let appid = id.strip_prefix("steam:").unwrap_or_default();
        if appid.is_empty() {
            continue;
        }
        let local_steam = steam.get(appid).copied().unwrap_or(0) as i64;
        let remote_steam = remote.get(appid).copied().unwrap_or(0);
        let existing = game
            .get("playtime_minutes")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let added = game
            .get("playtime_added_minutes")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let minutes = existing.max(local_steam).max(remote_steam) + added;
        if minutes > 0 {
            if let Some(object) = game.as_object_mut() {
                object.insert("playtime_minutes".into(), json!(minutes));
            }
        }
    }
    // Jogo adicionado à biblioteca e instalado depois pelo cliente Steam: o ACF
    // real (StateFlags & 4 + common/<installdir>) é a evidência. Só a resposta
    // é enriquecida — launch, playtime e overrides seguem intactos.
    let candidates = steam_service::pending_steam_appids(&games);
    if !candidates.is_empty() {
        let installed = steam_service::installed_appids_in(home, &candidates);
        steam_service::apply_installed_flags(&mut games, &installed);
    }
    games
}

fn arg_string(args: &[Value], index: usize) -> String {
    args.get(index)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn arg_value(args: &[Value], index: usize) -> Value {
    args.get(index).cloned().unwrap_or_else(|| json!({}))
}

async fn friends_channel(state: &AppState, channel: &str, args: Vec<Value>) -> Value {
    let service = match state.friends_service(channel) {
        Ok(service) => service,
        Err(_) => return json!({ "ok": false, "error": "nao_logado" }),
    };
    let result = match channel {
        "friends:search" => service.search(&arg_string(&args, 0)).await,
        "friends:send" => service.send(&arg_string(&args, 0)).await,
        "friends:accept" => service.accept(&arg_string(&args, 0)).await,
        "friends:cancel" => service.cancel(&arg_string(&args, 0)).await,
        "friends:list" => {
            let forcar = arg_value(&args, 0)
                .get("forcar")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            service.list(forcar).await
        }
        "friends:achievements" => {
            service.friend_achievements_cached(&arg_string(&args, 0)).await
        }
        "friends:profile" => service.friend_profile(&arg_string(&args, 0)).await,
        "friends:remove" => service.remove_friend(&arg_string(&args, 0)).await,
        _ => return json!({ "ok": false, "error": "canal_desconhecido" }),
    };
    match result {
        Ok(value) => value,
        Err(error) => {
            let mut envelope = error.to_friends_envelope();
            if channel == "friends:list" {
                if let Some(object) = envelope.as_object_mut() {
                    object.insert("deCache".into(), Value::Bool(false));
                }
            }
            envelope
        }
    }
}

async fn community_channel(state: &AppState, channel: &str, args: Vec<Value>) -> Value {
    let service = match state.community_service(channel) {
        Ok(service) => service,
        Err(_) => {
            return json!({
                "ok": false,
                "error": "nao_logado",
                "code": "nao_logado"
            })
        }
    };
    let result = match channel {
        "community:reviews" => {
            let appid = arg_string(&args, 0);
            let options = PageOptions::from_value(&arg_value(&args, 1));
            service.list_reviews(&appid, &options).await
        }
        "community:review:create" => service.create_review(&arg_value(&args, 0)).await,
        "community:review:update" => {
            service
                .update_review(&arg_string(&args, 0), &arg_value(&args, 1))
                .await
        }
        "community:review:remove" => service.remove_review(&arg_string(&args, 0)).await,
        "community:review:report" => {
            service
                .report_review(&arg_string(&args, 0), &arg_value(&args, 1))
                .await
        }
        "community:collections" => {
            let options = PageOptions::from_value(&arg_value(&args, 0));
            service.list_collections(&options).await
        }
        "community:collection:get" => service.get_collection(&arg_string(&args, 0)).await,
        "community:collection:create" => service.create_collection(&arg_value(&args, 0)).await,
        "community:collection:update" => {
            service
                .update_collection(&arg_string(&args, 0), &arg_value(&args, 1))
                .await
        }
        "community:collection:remove" => service.remove_collection(&arg_string(&args, 0)).await,
        "community:collection:item:add" => {
            service
                .add_collection_item(&arg_string(&args, 0), &arg_string(&args, 1))
                .await
        }
        "community:collection:item:replace" => {
            let id = arg_string(&args, 0);
            let items = arg_value(&args, 1)
                .as_array()
                .cloned()
                .unwrap_or_default();
            service.replace_collection_items(&id, &items).await
        }
        "community:collection:item:remove" => {
            service
                .remove_collection_item(&arg_string(&args, 0), &arg_string(&args, 1))
                .await
        }
        "community:collection:report" => {
            service
                .report_collection(&arg_string(&args, 0), &arg_value(&args, 1))
                .await
        }
        _ => return json!({ "ok": false, "error": "canal_desconhecido" }),
    };
    match result {
        Ok(value) => value,
        Err(error) => error.to_community_envelope(),
    }
}

struct RaFileStorage {
    data_dir: PathBuf,
}

impl RaConfigStorage for RaFileStorage {
    fn read_config(&self) -> Value {
        read_config(&self.data_dir)
    }

    fn write_config_patch(&self, patch: &Value) -> Result<Value, String> {
        arcadia_store::config::write_config_patch(&self.data_dir, patch)
            .map_err(|error| error.to_string())
    }
}

const ALLOWED_GAME_SETTINGS: &[&str] = &[
    "wineVersion",
    "prefixPath",
    "uplayId",
    "upcId",
    "autoDXVK",
    "autoNVAPI",
    "autoVKD3D",
    "esync",
    "fsync",
    "wineWayland",
    "wow64",
    "fsrHack",
    "gamescope",
    "gsHdr",
    "gsWidth",
    "gsHeight",
    "gsFps",
    "gsWindowMode",
    "gsFramerateLimit",
    "dxvkHud",
    "mangohud",
    "gamemode",
    "verboseLogs",
    "gameArgs",
    "exePath",
    "scriptPre",
    "scriptPost",
    "wrappers",
    "envVars",
    "emulatorId",
    "romPath",
    "emulatorArgs",
    "emulatorCorePath",
];

fn game_settings_path(state: &AppState, _id: &str) -> PathBuf {
    account_file(
        &state.data_dir,
        state.account().as_deref(),
        "game_settings.json",
    )
}

fn game_default_prefix(state: &AppState, id: &str) -> String {
    let config = read_config(&state.data_dir);
    let base = config
        .get("default_wine_prefix_path")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            arcadia_store::paths::home_dir()
                .join("Games")
                .join("Arcadia")
                .join("Prefixes")
                .to_string_lossy()
                .into_owned()
        });
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    Path::new(&base).join(safe).to_string_lossy().into_owned()
}

fn read_json_object(path: &std::path::Path) -> Map<String, Value> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Map::new();
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn write_json_object(
    path: &std::path::Path,
    value: &Value,
    channel: &str,
) -> Result<(), IpcError> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| IpcError::new("serialize", error.to_string(), channel))?;
    arcadia_store::atomic::write_atomic_text(path, &text)
        .map_err(|error| IpcError::new("io", error.to_string(), channel))
}

fn valid_custom_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("custom:") else {
        return false;
    };
    let mut chars = rest.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let first_ok = first.is_ascii_lowercase() || first.is_ascii_digit();
    first_ok
        && rest.chars().count() <= 101
        && rest
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn custom_games_result(state: &AppState) -> Value {
    json!({
        "ok": true,
        "games": read_games(&state.data_dir, state.account().as_deref())
    })
}

fn custom_game_add(state: &AppState, payload: Value) -> Result<Value, IpcError> {
    let id = payload.get("id").and_then(Value::as_str).unwrap_or_default().trim();
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let platform = payload
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("windows");
    let is_emulator = platform == "emulator";

    if !valid_custom_id(id) || title.is_empty() || title.chars().count() > 200 {
        return Ok(json!({ "ok": false, "error": "título ou identificador inválido" }));
    }
    if is_emulator {
        let emulator = payload.get("emulatorId").and_then(Value::as_str).unwrap_or_default();
        let rom = payload.get("romPath").and_then(Value::as_str).unwrap_or_default();
        if emulator.is_empty() || rom.is_empty() {
            return Ok(json!({ "ok": false, "error": "configuração do emulador inválida" }));
        }
    } else {
        let exe = payload.get("exe").and_then(Value::as_str).unwrap_or_default();
        if exe.trim().is_empty() || exe.contains('\0') {
            return Ok(json!({ "ok": false, "error": "título e executável são obrigatórios" }));
        }
    }

    let path = account_file(
        &state.data_dir,
        state.account().as_deref(),
        "custom_games.json",
    );
    let mut games = match std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    if games
        .iter()
        .any(|game| game.get("id").and_then(Value::as_str) == Some(id))
    {
        return Ok(json!({ "ok": false, "error": "já existe um jogo com esse nome" }));
    }

    let mut entry = Map::new();
    entry.insert("id".into(), json!(id));
    entry.insert("title".into(), json!(title));
    entry.insert("launcher".into(), json!("custom"));
    entry.insert("platform".into(), json!(platform));
    entry.insert("installed".into(), json!(true));
    if !is_emulator {
        entry.insert(
            "exe".into(),
            payload.get("exe").cloned().unwrap_or(Value::Null),
        );
    }
    games.push(Value::Object(entry));
    write_json_object(&path, &Value::Array(games), "customgame:add")?;
    Ok(custom_games_result(state))
}

fn custom_game_update(state: &AppState, payload: Value) -> Result<Value, IpcError> {
    let id = payload.get("id").and_then(Value::as_str).unwrap_or_default();
    let path = account_file(
        &state.data_dir,
        state.account().as_deref(),
        "custom_games.json",
    );
    let mut games = match std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    let Some(game) = games
        .iter_mut()
        .find(|game| game.get("id").and_then(Value::as_str) == Some(id))
    else {
        return Ok(json!({ "ok": false, "error": "jogo não encontrado" }));
    };
    let Some(object) = game.as_object_mut() else {
        return Ok(json!({ "ok": false, "error": "jogo inválido" }));
    };

    if let Some(title) = payload.get("title").and_then(Value::as_str) {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 200 {
            return Ok(json!({ "ok": false, "error": "título inválido" }));
        }
        object.insert("title".into(), json!(title));
    }
    if let Some(platform) = payload.get("platform").and_then(Value::as_str) {
        if matches!(platform, "emulator" | "windows" | "linux") {
            object.insert("platform".into(), json!(platform));
        }
    }
    if let Some(exe) = payload.get("exe").and_then(Value::as_str) {
        if exe.contains('\0') {
            return Ok(json!({ "ok": false, "error": "executável inválido" }));
        }
        if !exe.is_empty() {
            object.insert("exe".into(), json!(exe));
        }
    }
    if object.get("platform").and_then(Value::as_str) == Some("emulator") {
        object.remove("exe");
    }

    write_json_object(&path, &Value::Array(games), "customgame:update")?;
    Ok(custom_games_result(state))
}

async fn sync_delete_achievement(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let payload = args.first().cloned().unwrap_or_else(|| json!({}));
    let appid = payload.get("appid").and_then(Value::as_str).unwrap_or_default();
    let apiname = payload
        .get("apiname")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if appid.is_empty() || apiname.is_empty() {
        return Ok(json!({ "ok": false, "error": "parametros_invalidos" }));
    }
    let engine = match state.sync_engine(channel) {
        Ok(engine) => engine,
        Err(_) => return Ok(json!({ "ok": false, "error": "nao_logado", "retryable": false })),
    };
    match engine.delete_achievement(appid, apiname).await {
        Ok(()) => Ok(json!({ "ok": true })),
        Err(error) => Ok(sync_error_json(&error)),
    }
}

async fn account_sign_in(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let payload = args.first().cloned().unwrap_or_else(|| json!({}));
    let username = payload
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let password = payload
        .get("password")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if !valid_username(&username) {
        return Ok(json!({ "ok": false, "error": "username_invalido" }));
    }
    if password.is_empty() {
        return Ok(json!({ "ok": false, "error": "senha_curta" }));
    }

    let api = state.api().ok_or_else(|| {
        IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
    })?;
    match api.sign_in_with_username(&username, password).await {
        Ok(response) => {
            state.install_session_memory(&response.session);
            trigger_reconcile(state, &response.session);
            Ok(json!({ "ok": true }))
        }
        Err(error) => Ok(json!({ "ok": false, "error": api_failure_message(&error) })),
    }
}

/// Pull/reconcile em background após login, como o `setImmediate` do Electron.
/// Fire-and-forget: a resposta de login não espera a rede.
fn trigger_reconcile(state: &AppState, session: &Session) {
    let Some(account) = account_from_session(session) else {
        return;
    };
    let Ok(engine) = state.sync_engine("sync:now") else {
        return;
    };
    if engine.scope().active() != Some(account.as_str()) {
        return;
    }
    let sink = lock(&state.background_events).clone();
    tokio::spawn(async move {
        if let Ok(report) = engine.reconcile().await {
            if let Some(sink) = sink {
                if report.library_changed {
                    sink("library:changed", json!({ "source": "sync" }));
                }
                let state = engine.state();
                sink(
                    "sync:state",
                    json!({
                        "lastPullAt": state.last_pull_at,
                        "lastSyncAt": state.last_sync_at,
                        "lastError": state.last_error,
                        "queueLen": state.queue_len
                    }),
                );
            }
        }
    });
}

/// Sobe o registro de fontes para a conta antes de responder ao usuário. A
/// ação local já terminou; uma falha de rede não desfaz a fonte no disco e o
/// próximo reconcile tenta de novo.
async fn push_sources_to_account(state: &AppState, channel: &str) {
    let Ok(engine) = state.sync_engine(channel) else {
        return;
    };
    if !engine.push_sources_enabled() {
        return;
    }
    if let Err(error) = engine.push_sources().await {
        if error != SyncError::PullOnly {
            eprintln!("[sources] sincronização com a conta: {error}");
        }
    }
}

async fn account_sign_up(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let payload = args.first().cloned().unwrap_or_else(|| json!({}));
    let email = payload
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let username = payload
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let password = payload
        .get("password")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if !valid_email(&email) {
        return Ok(json!({ "ok": false, "error": "email_invalido" }));
    }
    if !valid_username(&username) {
        return Ok(json!({ "ok": false, "error": "username_invalido" }));
    }
    if password.chars().count() < 6 {
        return Ok(json!({ "ok": false, "error": "senha_curta" }));
    }

    let api = state.api().ok_or_else(|| {
        IpcError::new("api_unavailable", "cliente do backend indisponível", channel)
    })?;

    match api
        .rpc("username_available", json!({ "p_username": username }))
        .await
    {
        Ok(Value::Bool(true)) => {}
        Ok(_) => return Ok(json!({ "ok": false, "error": "username_ocupado" })),
        Err(error) => {
            return Ok(json!({ "ok": false, "error": api_failure_message(&error) }))
        }
    }

    match api
        .auth()
        .sign_up(
            &email,
            password,
            Some(json!({ "data": { "username": username } })),
        )
        .await
    {
        Ok(response) => {
            let Some(session) = response.session else {
                return Ok(json!({ "ok": false, "error": "confirmacao_necessaria" }));
            };
            state.install_session_memory(&session);
            trigger_reconcile(state, &session);
            let username_real = profile_username(api, &session)
                .await
                .unwrap_or_else(|| username.clone());
            Ok(json!({ "ok": true, "usernameReal": username_real }))
        }
        Err(error) => Ok(json!({ "ok": false, "error": api_failure_message(&error) })),
    }
}

async fn account_sign_out(
    state: &AppState,
    _channel: &str,
) -> Result<Value, IpcError> {
    let network_error = match state.api() {
        Some(api) => api.auth().sign_out().await.err(),
        None => {
            SavedSession(state.data_dir.clone()).store(None);
            None
        }
    };
    // Derruba os canais antes de esquecer a sessão: sem isso, o socket tentaria
    // reconectar com um token que não existe mais.
    state.realtime.parar_tudo();
    state.forget_session();
    match network_error {
        Some(error) => Ok(json!({ "ok": false, "error": api_failure_message(&error) })),
        None => Ok(json!({ "ok": true })),
    }
}

async fn account_profile(state: &AppState, channel: &str) -> Result<Value, IpcError> {
    let Some(session) = state.current_session() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let Some(api) = state.api() else {
        return Err(IpcError::new(
            "api_unavailable",
            "cliente do backend indisponível",
            channel,
        ));
    };
    let Some(user_id) = session.user_id() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };

    let row = match api
        .from("profiles")
        .select(
            "username, avatar_url, display_name, summary, country, city, showcase, background_url, banner_url",
        )
        .eq("id", user_id)
        .maybe_single()
        .execute()
        .await
    {
        Ok(row) => row,
        Err(error) => return Ok(json!({ "ok": false, "error": api_failure_message(&error) })),
    };

    let text = |key: &str| row.get(key).cloned().unwrap_or(Value::Null);
    let showcase = match row.get("showcase") {
        Some(Value::Array(items)) => Value::Array(items.clone()),
        _ => json!([]),
    };
    Ok(json!({
        "ok": true,
        "profile": {
            "username": text("username"),
            "avatar_url": text("avatar_url"),
            "display_name": text("display_name"),
            "summary": text("summary"),
            "country": text("country"),
            "city": text("city"),
            "showcase": showcase,
            "background_url": text("background_url"),
            "banner_url": text("banner_url"),
        }
    }))
}

const PROFILE_FIELDS: [&str; 7] = [
    "display_name",
    "summary",
    "country",
    "city",
    "showcase",
    "background_url",
    "banner_url",
];

async fn account_update_profile(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let Some(session) = state.current_session() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let Some(api) = state.api() else {
        return Err(IpcError::new(
            "api_unavailable",
            "cliente do backend indisponível",
            channel,
        ));
    };
    let Some(user_id) = session.user_id() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let payload = args.first().cloned().unwrap_or_else(|| json!({}));
    let mut patch = Map::new();
    for field in PROFILE_FIELDS {
        if let Some(value) = payload.get(field) {
            patch.insert(field.to_string(), value.clone());
        }
    }
    if patch.is_empty() {
        return Ok(json!({ "ok": false, "error": "sem_campos" }));
    }
    match api
        .from("profiles")
        .update(Value::Object(patch))
        .eq("id", user_id)
        .execute()
        .await
    {
        Ok(_) => Ok(json!({ "ok": true })),
        Err(error) => Ok(json!({ "ok": false, "error": api_failure_message(&error) })),
    }
}

fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 12 {
        return None;
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some(".png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(".jpg");
    }
    if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some(".webp");
    }
    if bytes.starts_with(&[0x47, 0x49, 0x46, 0x38]) {
        return Some(".gif");
    }
    None
}

async fn upload_avatar(
    api: &ApiClient,
    user_id: &str,
    bytes: Vec<u8>,
    mime: &str,
    extension: &str,
) -> Value {
    let name = format!(
        "{user_id}/{}{}",
        chrono::Utc::now().timestamp_millis(),
        extension
    );
    let base = api.config().url.trim_end_matches('/');
    let old = api
        .from("profiles")
        .select("avatar_url")
        .eq("id", user_id)
        .maybe_single()
        .execute()
        .await
        .ok()
        .and_then(|row| row.get("avatar_url").and_then(Value::as_str).map(str::to_string));

    if let Err(error) = api
        .storage_from("avatars")
        .upload(&name, bytes, mime, false)
        .await
    {
        return json!({ "ok": false, "error": api_failure_message(&error) });
    }
    let avatar_url = format!("{base}/storage/v1/object/public/avatars/{name}");
    if let Err(error) = api
        .from("profiles")
        .update(json!({ "avatar_url": avatar_url }))
        .eq("id", user_id)
        .execute()
        .await
    {
        return json!({ "ok": false, "error": api_failure_message(&error) });
    }
    if let Some(old) = old {
        let prefix = format!("{base}/storage/v1/object/public/avatars/");
        if let Some(previous) = old.strip_prefix(&prefix) {
            if previous != name {
                let _ = api.storage_from("avatars").remove(&[previous]).await;
            }
        }
    }
    json!({ "ok": true, "avatar_url": avatar_url })
}

/// Converte o que a UI mandou num caminho de arquivo utilizável.
///
/// O `profile:pickImage` devolve `file://<caminho>?t=<timestamp>` — o `t` é
/// cache-buster para o `<img>` do renderer, não faz parte do arquivo. Ler o
/// caminho sem limpar a query falha com `ENOENT`, e o erro sobe como
/// `avatar_ilegivel` (ou `arquivo_ilegivel`), escondendo a causa real.
///
/// Espelha `caminhoDeArquivo()` de `app/electron/supabase/auth.js`: remove o
/// esquema, corta `?query` e `#hash`, e decodifica percent-encoding.
fn caminho_de_arquivo(entrada: &str) -> String {
    let sem_esquema = entrada.strip_prefix("file://").unwrap_or(entrada);
    let sem_query = sem_esquema
        .split('?')
        .next()
        .unwrap_or(sem_esquema)
        .split('#')
        .next()
        .unwrap_or(sem_esquema);
    percent_decode(sem_query)
}

/// Decodifica `%XX` mantendo o resto intacto. Entrada inválida volta como veio.
fn percent_decode(valor: &str) -> String {
    let bytes = valor.as_bytes();
    let mut saida = Vec::with_capacity(bytes.len());
    let mut indice = 0;
    while indice < bytes.len() {
        if bytes[indice] == b'%' && indice + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[indice + 1..indice + 3]).ok();
            if let Some(hex) = hex {
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    saida.push(byte);
                    indice += 3;
                    continue;
                }
            }
        }
        saida.push(bytes[indice]);
        indice += 1;
    }
    String::from_utf8(saida).unwrap_or_else(|_| valor.to_string())
}

async fn account_set_avatar_path(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let Some(session) = state.current_session() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let Some(api) = state.api() else {
        return Err(IpcError::new(
            "api_unavailable",
            "cliente do backend indisponível",
            channel,
        ));
    };
    let Some(user_id) = session.user_id() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let raw = args.first().and_then(Value::as_str).unwrap_or_default();
    // O path chega como `file://…?t=<stamp>`; a query não é parte do arquivo.
    let path = caminho_de_arquivo(raw);
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(json!({ "ok": false, "error": "avatar_ilegivel" }));
    };
    if bytes.len() > 5 * 1024 * 1024 {
        return Ok(json!({ "ok": false, "error": "avatar_grande" }));
    }
    let Some(extension) = image_extension(&bytes) else {
        return Ok(json!({ "ok": false, "error": "avatar_nao_imagem" }));
    };
    let mime = match extension {
        ".png" => "image/png",
        ".jpg" => "image/jpeg",
        ".webp" => "image/webp",
        _ => "image/gif",
    };
    Ok(upload_avatar(api, user_id, bytes, mime, extension).await)
}

fn mime_for_extension(extension: &str) -> &'static str {
    match extension {
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".mp4" | ".m4v" => "video/mp4",
        ".webm" => "video/webm",
        ".mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

async fn account_set_background(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let Some(session) = state.current_session() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let Some(api) = state.api() else {
        return Err(IpcError::new(
            "api_unavailable",
            "cliente do backend indisponível",
            channel,
        ));
    };
    let Some(user_id) = session.user_id() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let raw = args.first().and_then(Value::as_str).unwrap_or_default();
    // Mesmo caso do avatar: `file://…?t=<stamp>` — a query quebra o read.
    let path = caminho_de_arquivo(raw);
    let kind = args.get(1).and_then(Value::as_str).unwrap_or("background");
    let field = if kind == "banner" {
        "banner_url"
    } else {
        "background_url"
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(json!({ "ok": false, "error": "arquivo_ilegivel" }));
    };
    if bytes.len() > 25 * 1024 * 1024 {
        return Ok(json!({ "ok": false, "error": "arquivo_grande" }));
    }
    let extension = std::path::Path::new(&path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{}", value.to_ascii_lowercase()))
        .unwrap_or_else(|| ".png".to_string());
    let mime = mime_for_extension(&extension);
    let name = format!(
        "{user_id}/{}-{}{}",
        if kind == "banner" { "banner" } else { "background" },
        chrono::Utc::now().timestamp_millis(),
        extension
    );
    let base = api.config().url.trim_end_matches('/');
    if let Err(error) = api
        .storage_from("avatars")
        .upload(&name, bytes, mime, false)
        .await
    {
        return Ok(json!({ "ok": false, "error": api_failure_message(&error) }));
    }
    let url = format!("{base}/storage/v1/object/public/avatars/{name}");
    if let Err(error) = api
        .from("profiles")
        .update(json!({ field: url }))
        .eq("id", user_id)
        .execute()
        .await
    {
        return Ok(json!({ "ok": false, "error": api_failure_message(&error) }));
    }
    Ok(json!({ "ok": true, "url": url }))
}

async fn account_set_avatar_bytes(
    state: &AppState,
    channel: &str,
    args: Vec<Value>,
) -> Result<Value, IpcError> {
    let Some(session) = state.current_session() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let Some(api) = state.api() else {
        return Err(IpcError::new(
            "api_unavailable",
            "cliente do backend indisponível",
            channel,
        ));
    };
    let Some(user_id) = session.user_id() else {
        return Ok(json!({ "ok": false, "error": "nao_logado" }));
    };
    let Some(bytes) = args
        .first()
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_u64)
                .filter(|value| *value <= 255)
                .map(|value| value as u8)
                .collect::<Vec<u8>>()
        })
    else {
        return Ok(json!({ "ok": false, "error": "avatar_ilegivel" }));
    };
    if bytes.is_empty() {
        return Ok(json!({ "ok": false, "error": "avatar_ilegivel" }));
    }
    if bytes.len() > 5 * 1024 * 1024 {
        return Ok(json!({ "ok": false, "error": "avatar_grande" }));
    }
    let Some(extension) = image_extension(&bytes) else {
        return Ok(json!({ "ok": false, "error": "avatar_nao_imagem" }));
    };
    let mime = args
        .get(1)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(match extension {
            ".png" => "image/png",
            ".jpg" => "image/jpeg",
            ".webp" => "image/webp",
            _ => "image/gif",
        });
    Ok(upload_avatar(api, user_id, bytes, mime, extension).await)
}

async fn profile_username(api: &ApiClient, session: &Session) -> Option<String> {
    let user_id = session.user_id()?;
    let row = api
        .from("profiles")
        .select("username")
        .eq("id", user_id)
        .maybe_single()
        .execute()
        .await
        .ok()?;
    row.get("username")
        .and_then(Value::as_str)
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockShell;

    impl Shell for MockShell {
        fn minimize(&self) {}
        fn toggle_maximize(&self) {}
        fn close(&self) {}
        fn quit(&self) {}
        fn set_fullscreen(&self, _on: bool) -> Result<(), String> {
            Ok(())
        }
        fn toggle_fullscreen(&self) -> Result<(), String> {
            Ok(())
        }
        fn is_focused(&self) -> bool {
            true
        }
        fn boot_video(&self) -> Option<Vec<u8>> {
            None
        }
        fn emit(&self, _event: &str, _payload: Value) {}
    }

    fn state() -> AppState {
        AppState::new(std::env::temp_dir())
    }

    #[tokio::test]
    async fn profile_refresh_survives_restart_and_logout_removes_the_saved_session() {
        use wiremock::matchers::{body_json, header, method, path, query_param};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let root = std::env::temp_dir().join(format!(
            "arcadia-session-{}-{}",
            std::process::id(),
            server.address().port()
        ));
        let new_state = || {
            let config = arcadia_api::ApiConfig::resolve(Some(&server.uri()), None, None, None);
            AppState::with_api(root.clone(), Arc::new(ApiClient::new(config).unwrap()))
        };
        arcadia_store::session::save_session(&root, &json!({
            "access_token": "old.access",
            "refresh_token": "old.refresh",
            "user": { "id": "user-1" }
        })).unwrap();

        Mock::given(method("GET"))
            .and(path("/rest/v1/profiles"))
            .and(header("authorization", "Bearer old.access"))
            .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "JWT expired"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/auth/v1/token"))
            .and(query_param("grant_type", "refresh_token"))
            .and(body_json(json!({"refresh_token": "old.refresh"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "access_token": "new.access",
                "refresh_token": "new.refresh",
                "expires_in": 3600
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/rest/v1/profiles"))
            .and(header("authorization", "Bearer new.access"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([{"username": "ana"}])))
            .expect(2)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/auth/v1/logout"))
            .and(header("authorization", "Bearer new.access"))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;

        let state = new_state();
        let profile = dispatch_async(&state, &MockShell, "account:profile", vec![]).await.unwrap();
        assert_eq!(profile["profile"]["username"], "ana");
        let saved = arcadia_store::session::load_session(&root).unwrap().unwrap();
        assert_eq!(saved["refresh_token"], "new.refresh");
        assert!(saved["expires_at"].is_i64());
        drop(state);

        let state = new_state();
        let profile = dispatch_async(&state, &MockShell, "account:profile", vec![]).await.unwrap();
        assert_eq!(profile["profile"]["username"], "ana");
        let logout = dispatch_async(&state, &MockShell, "account:signOut", vec![]).await.unwrap();
        assert_eq!(logout["ok"], true);
        let status = dispatch_async(&state, &MockShell, "account:status", vec![]).await.unwrap();
        assert!(status["session"].is_null());
        assert!(arcadia_store::session::load_session(&root).unwrap().is_none());
    }

    #[tokio::test]
    async fn source_add_uses_the_shell_browser_for_cloudflare_and_keeps_the_original_url() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        struct Browser(std::sync::atomic::AtomicUsize);
        #[async_trait::async_trait]
        impl ChallengeSolver for Browser {
            async fn resolve(&self, url: &str) -> Option<Value> {
                assert!(url.ends_with("/source.json"));
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Some(json!({"name": "Verified source", "downloads": [
                    {"title": "Portal 2", "uris": ["magnet:?xt=urn:btih:abc"]}
                ]}))
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/source.json", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = [0; 4096];
                socket.read(&mut bytes).await.unwrap();
                socket.write_all(b"HTTP/1.1 403 Forbidden\r\nServer: cloudflare\r\nCf-Mitigated: challenge\r\nContent-Length: 9\r\nConnection: close\r\n\r\nchallenge").await.unwrap();
            }
        });
        let root = std::env::temp_dir().join(format!("arcadia-source-browser-ipc-{}", std::process::id()));
        let api = ApiClient::new(arcadia_api::ApiConfig::resolve(
            Some("http://127.0.0.1:9"), None, None, None,
        )).unwrap();
        let mut state = AppState::with_api(root.clone(), Arc::new(api));
        // A injeção também funciona se a UI já acessou o registro.
        state.source_registry("sources:list").unwrap();
        let browser = Arc::new(Browser(std::sync::atomic::AtomicUsize::new(0)));
        state.set_source_challenge_solver(browser.clone());
        let added = dispatch_async(&state, &MockShell, "sources:add", vec![json!(url)]).await.unwrap();
        assert_eq!(added["ok"], true);
        assert_eq!(added["source"]["count"], 1);
        assert_eq!(added["source"]["url"], url);
        let synced = dispatch_async(&state, &MockShell, "sources:sync", vec![]).await.unwrap();
        assert_eq!(synced["results"][0]["ok"], true);
        assert_eq!(browser.0.load(std::sync::atomic::Ordering::SeqCst), 2);
        let registry = state.source_registry("sources:search").unwrap();
        assert_eq!(registry.cached_download_offers("Portal 2").await.offers.len(), 1);
        server.await.unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn source_downloads_resolve_uncached_account_sources_through_the_remote_catalog() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = tokio::time::timeout(std::time::Duration::from_secs(10), listener.accept()).await.unwrap().unwrap();
            let mut request = [0; 4096];
            let read = socket.read(&mut request).await.unwrap();
            assert!(String::from_utf8_lossy(&request[..read]).starts_with("GET /catalog/v1/sources/remote/games "));
            let body = json!({"data": {"name": "Remote source", "downloads": [
                {"title": "Portal 2", "uris": ["https://example.test/game.zip", "magnet:?xt=urn:btih:abc"]},
                {"title": "Portal 3", "uris": ["https://example.test/wrong.zip"]}
            ]}}).to_string();
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let root = std::env::temp_dir().join(format!("arcadia-sources-remote-ipc-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("sources.json"), json!([
            {"id": "remote", "name": "Connected source", "url": "invalid-url", "addedAt": 1}
        ]).to_string()).unwrap();
        let api = ApiClient::new(arcadia_api::ApiConfig::resolve(Some(&format!("http://{address}")), None, None, None)).unwrap();
        let state = AppState::with_api(root.clone(), Arc::new(api));
        let result = dispatch_async(&state, &MockShell, "sources:search", vec![json!({
            "query": "Portal 2", "downloadable": true,
        })]).await.unwrap();
        assert_eq!(result["offers"].as_array().unwrap().len(), 1);
        assert_eq!(result["offers"][0]["source"], "Connected source");
        assert_eq!(result["offers"][0]["uris"].as_array().unwrap().len(), 2);
        assert!(result["unavailable_sources"].as_array().unwrap().is_empty());
        assert!(root.join("sources/remote.json").exists());
        server.await.unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    /// O `pickImage` devolve `file://…?t=<stamp>`; ler sem cortar a query dava
    /// ENOENT e virava `avatar_ilegivel` para qualquer imagem.
    #[test]
    fn caminho_de_arquivo_remove_query_e_hash() {
        assert_eq!(
            caminho_de_arquivo("file:///home/user/avatar.gif?t=1795120259552"),
            "/home/user/avatar.gif"
        );
        assert_eq!(
            caminho_de_arquivo("/home/user/avatar.png#cache"),
            "/home/user/avatar.png"
        );
        assert_eq!(
            caminho_de_arquivo("file:///tmp/meu%20avatar.jpg"),
            "/tmp/meu avatar.jpg"
        );
        // Entrada sem esquema e sem query passa intacta.
        assert_eq!(caminho_de_arquivo("/dados/avatar.webp"), "/dados/avatar.webp");
    }

    /// Prova o bug de ponta a ponta: o arquivo existe, mas o path com `?t=`
    /// não. Depois do fix, os bytes são lidos.
    #[test]
    fn avatar_com_cache_buster_no_path_e_lido() {
        let dir = std::env::temp_dir().join(format!("avatar-fix-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let arquivo = dir.join("avatar.png");
        // PNG mínimo válido (magic bytes + IHDR), suficiente para o read.
        std::fs::write(&arquivo, b"\x89PNG\r\n\x1a\n").unwrap();

        let com_query = format!("file://{}?t=1795120259552", arquivo.display());
        // Sem o fix: read falha.
        assert!(std::fs::read(com_query.strip_prefix("file://").unwrap()).is_err());
        // Com o fix: read funciona.
        let limpo = caminho_de_arquivo(&com_query);
        assert!(std::fs::read(&limpo).is_ok());
        assert_eq!(limpo, arquivo.to_string_lossy());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn percent_decode_preserva_o_que_nao_e_escape() {
        assert_eq!(percent_decode("100%25 pronto"), "100% pronto");
        assert_eq!(percent_decode("sem-escape"), "sem-escape");
        // `%zz` não é hex válido: fica como veio.
        assert_eq!(percent_decode("a%zzb"), "a%zzb");
    }

    /// Os canais de auto-update respondem no formato que a UI consome, mesmo
    /// quando não há update (canal `fonte` no test run).
    #[test]
    fn canais_de_update_respondem_no_formato_da_ui() {
        let state = state();

        let estado = dispatch(&state, &MockShell, "update:packaged:state", vec![]).unwrap();
        for campo in [
            "canal",
            "suportado",
            "versaoAtual",
            "versaoNova",
            "tamanho",
            "fase",
            "progresso",
            "erro",
            "erroDeFundo",
            "erroAcao",
            "jaAvisado",
            "jogoRodando",
        ] {
            assert!(
                estado.get(campo).is_some(),
                "update:packaged:state sem o campo `{campo}`"
            );
        }
        assert_eq!(estado["versaoAtual"], APP_VERSION);

        let checagem = dispatch(
            &state,
            &MockShell,
            "update:packaged:check",
            vec![json!({ "manual": true })],
        )
        .unwrap();
        assert!(checagem.get("ok").is_some());
        assert!(checagem.get("disponivel").is_some());

        // Sem canal empacotado, baixar/instalar recusa de forma limpa.
        let baixar = dispatch(&state, &MockShell, "update:packaged:download", vec![]).unwrap();
        assert_eq!(baixar["ok"], false);
        let instalar = dispatch(&state, &MockShell, "update:packaged:install", vec![]).unwrap();
        assert_eq!(instalar["ok"], false);

        let avisado = dispatch(
            &state,
            &MockShell,
            "update:packaged:jaAvisado",
            vec![json!({ "versao": "9.9.9" })],
        )
        .unwrap();
        assert_eq!(avisado["ok"], true);
    }

    /// Presença do Discord não pode derrubar nem atrasar o launch.
    #[test]
    fn discord_desligado_nao_interfere_no_launch() {
        let state = state();
        // Sem config de presença, as chamadas são no-op silencioso.
        state.discord.set_game("Qualquer Jogo", "steam");
        state.discord.clear();
        // O estado do updater segue consultável depois (nenhum lock envenenado).
        let estado = dispatch(&state, &MockShell, "update:packaged:state", vec![]).unwrap();
        assert_eq!(estado["versaoAtual"], APP_VERSION);
    }

    #[test]
    fn manifest_matches_generated_channel_lists() {
        let raw = include_str!("../tests/fixtures/ipc-channels.json");
        let manifest: Value = serde_json::from_str(raw).unwrap();
        let manifest_invoke: Vec<&str> = manifest["invoke"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        let manifest_events: Vec<&str> = manifest["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert_eq!(manifest_invoke, channels::INVOKE_CHANNELS);
        assert_eq!(manifest_events, channels::EVENT_CHANNELS);
    }

    #[test]
    fn every_contract_channel_is_registered() {
        let state = state();
        for channel in channels::INVOKE_CHANNELS {
            let result = dispatch(&state, &MockShell, channel, Vec::new());
            match result {
                Ok(_) => {}
                Err(error) => assert_ne!(error.code, "unknown_channel", "canal não roteado: {channel}"),
            }
        }
    }

    #[test]
    fn unknown_channel_is_rejected() {
        let result = dispatch(&state(), &MockShell, "nope:channel", Vec::new());
        assert_eq!(result.unwrap_err().code, "unknown_channel");
    }

    #[test]
    fn config_get_redacts_secrets() {
        let dir = std::env::temp_dir().join(format!("arcadia-ipc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("config.json"),
            r#"{ "steam_api_key": "ABCDEF1234567890", "language": "pt-BR" }"#,
        )
        .unwrap();
        let state = AppState::new(dir.clone());
        let value = dispatch(&state, &MockShell, "config:get", Vec::new()).unwrap();
        assert_eq!(value["steam_api_key"], "ABC•••90");
        assert_eq!(value["language"], "pt-BR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_set_keeps_masked_secret() {
        let dir = std::env::temp_dir().join(format!("arcadia-ipc-secret-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("config.json"),
            r#"{ "steam_api_key": "ABCDEF1234567890" }"#,
        )
        .unwrap();
        let state = AppState::new(dir.clone());
        dispatch(
            &state,
            &MockShell,
            "config:set",
            vec![json!({ "steam_api_key": "ABC•••90", "language": "en-US" })],
        )
        .unwrap();
        let stored = read_config(&dir);
        assert_eq!(stored["steam_api_key"], "ABCDEF1234567890");
        assert_eq!(stored["language"], "en-US");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_set_removes_cleared_secrets_and_keeps_unrelated_fields() {
        let dir = std::env::temp_dir().join(format!("arcadia-ipc-clear-secret-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), r#"{"torbox_token":"mock-token","steam_api_key":"mock-key","language":"pt-BR","future_field":{"keep":true}}"#).unwrap();
        let state = AppState::new(dir.clone());
        let response = dispatch(&state, &MockShell, "config:set", vec![json!({"torbox_token":"", "steam_api_key":null})]).unwrap();
        let stored = read_config(&dir);
        assert!(stored.get("torbox_token").is_none(), "token limpo deve sair do disco");
        assert!(stored.get("steam_api_key").is_none());
        assert_eq!(stored["language"], "pt-BR");
        assert_eq!(stored["future_field"]["keep"], true);
        assert_eq!(response["config"], redact_config(&stored));
        assert!(!arcadia_catalog::hosters::has_debrid_configured(&stored));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_set_drops_keys_outside_allowlist() {
        let dir = std::env::temp_dir().join(format!("arcadia-ipc-allow-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        dispatch(
            &state,
            &MockShell,
            "config:set",
            vec![json!({ "language": "en-US", "evil_path": "C:/tmp/evil", "wine_arch": "x32" })],
        )
        .unwrap();
        let stored = read_config(&dir);
        assert_eq!(stored["language"], "en-US");
        assert_eq!(stored["wine_arch"], "x32");
        assert!(stored.get("evil_path").is_none(), "chave fora do allowlist não pode ser gravada");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn game_settings_set_filters_allowlist_and_persists() {
        let dir = std::env::temp_dir().join(format!("arcadia-gamesettings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        dispatch(
            &state,
            &MockShell,
            "gamesettings:set",
            vec![json!({
                "id": "steam:10",
                "patch": { "wineVersion": "GE-Proton9", "prefixPath": "C:/pfx", "evil": "x" }
            })],
        )
        .unwrap();
        let stored = read_json_object(&dir.join("game_settings.json"));
        assert_eq!(stored["steam:10"]["wineVersion"], "GE-Proton9");
        assert_eq!(stored["steam:10"]["prefixPath"], "C:/pfx");
        assert!(stored["steam:10"].get("evil").is_none());

        let got = dispatch(
            &state,
            &MockShell,
            "gamesettings:get",
            vec![json!("steam:10")],
        )
        .unwrap();
        assert_eq!(got["settings"]["wineVersion"], "GE-Proton9");
        assert!(got["defaultPrefix"].as_str().unwrap().contains("Prefixes"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn retroachievements_status_is_local() {
        let dir = std::env::temp_dir().join(format!("arcadia-ra-ipc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        let value = dispatch(&state, &MockShell, "retroachievements:status", Vec::new()).unwrap();
        assert!(value.is_object());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_add_to_library_creates_pending_and_owned() {
        let dir = std::env::temp_dir().join(format!("arcadia-addlib-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        let value = dispatch(
            &state,
            &MockShell,
            "store:addToLibrary",
            vec![json!({ "appid": "440", "title": "Team Fortress 2" })],
        )
        .unwrap();
        assert_eq!(value["ok"], true, "addToLibrary: {value}");
        assert!(value["games"]
            .as_array()
            .unwrap()
            .iter()
            .any(|game| game["id"] == "steam:440"));
        assert!(dir.join("pending_games.json").is_file());
        let removed = dispatch(
            &state,
            &MockShell,
            "store:removeFromLibrary",
            vec![json!("440")],
        )
        .unwrap();
        assert_eq!(removed["ok"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_edits_persist_for_the_account_and_roll_back_if_the_queue_cannot_be_written() {
        let dir = temp_case("store-account");
        let session = serde_json::from_value(json!({
            "access_token": "test-token",
            "user": { "id": "test-user", "user_metadata": { "username": "player" } }
        }))
        .unwrap();
        let state = AppState::new(dir.clone());
        state.install_session_memory(&session);
        let add_args = vec![json!({ "appid": "413150", "title": "Stardew Valley" })];
        let added = dispatch(&state, &MockShell, "store:addToLibrary", add_args.clone()).unwrap();
        assert_eq!(added["ok"], true);
        drop(state);

        let state = AppState::new(dir.clone());
        state.install_session_memory(&session);
        let games = read_games(&dir, Some("player"));
        assert_eq!(games[0]["id"], "steam:413150");
        assert!(read_games(&dir, None).is_empty());

        let scope = AccountScope::with_active(&dir, Some("player"));
        let queue = scope.account_file("library_sync_queue.json");
        assert_eq!(read_json_object(&queue)["steam:413150"]["title"], "Stardew Valley");
        let remove_args = vec![json!("413150")];
        let previous_queue = std::fs::read(&queue).unwrap();
        std::fs::write(&queue, b"invalid JSON").unwrap();
        let rejected = dispatch(
            &state,
            &MockShell,
            "store:removeFromLibrary",
            remove_args.clone(),
        )
        .unwrap();
        assert_eq!(rejected["ok"], false);
        assert_eq!(read_games(&dir, Some("player"))[0]["id"], "steam:413150");
        assert_eq!(arcadia_store::owned::read_owned(&scope), Some(vec![json!("steam:413150")]));

        std::fs::write(&queue, previous_queue).unwrap();
        let removed = dispatch(&state, &MockShell, "store:removeFromLibrary", remove_args).unwrap();
        assert_eq!(removed["ok"], true);
        assert_eq!(read_json_object(&queue)["steam:413150"]["removed"], true);
        assert!(read_games(&dir, Some("player")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_libraries_and_status_are_local() {
        let dir = std::env::temp_dir().join(format!("arcadia-store-ipc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        let libraries = dispatch(&state, &MockShell, "store:libraries", Vec::new()).unwrap();
        assert!(libraries.is_array());
        let status = dispatch(&state, &MockShell, "store:status", Vec::new()).unwrap();
        assert_eq!(status["hubcap_key"], false);
        assert!(status.get("steamDir").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn emulators_list_returns_envelope() {
        let dir = std::env::temp_dir().join(format!("arcadia-emu-ipc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        let value = dispatch(&state, &MockShell, "emulators:list", Vec::new()).unwrap();
        assert_eq!(value["ok"], true);
        assert!(value["emulators"].is_array());
        let _ = std::fs::remove_dir_all(&dir);
    }

    struct AchievementsFixtureHttp {
        page: Option<&'static str>,
        calls: std::sync::atomic::AtomicUsize,
        unlock_during_fetch: Option<PathBuf>,
    }

    #[async_trait::async_trait]
    impl arcadia_achievements::steam_page::AchievementsHttp for AchievementsFixtureHttp {
        async fn get(&self, url: &str, _timeout: std::time::Duration)
            -> Result<arcadia_achievements::steam_page::HttpResponse, String>
        {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            assert!(url.contains("/stats/1174180/achievements"));
            if let Some(path) = &self.unlock_during_fetch {
                std::fs::write(path, r#"{"1174180":{"custom":42,"items":[{"apiname":"Achievement1","achieved":true,"unlock":123,"localUnlock":true,"extra":"keep"}]}}"#).unwrap();
            }
            let body = self.page.ok_or_else(|| "offline (fixture)".to_string())?;
            Ok(arcadia_achievements::steam_page::HttpResponse { status: 200, body: body.into() })
        }
    }

    fn achievements_state(label: &str, page: Option<&'static str>, unlock_during_fetch: bool)
        -> (AppState, Arc<AchievementsFixtureHttp>)
    {
        let dir = std::env::temp_dir().join(format!("arcadia-ach-ipc-{label}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let http = Arc::new(AchievementsFixtureHttp { page,
            calls: std::sync::atomic::AtomicUsize::new(0),
            unlock_during_fetch: unlock_during_fetch.then(|| dir.join("achievements.json")),
        });
        let mut state = AppState::new(dir.clone());
        state.achievements_http = http.clone();
        *lock(&state.achievements_runtime) = Some(AchievementsRuntime::system(
            &dir, "", dir.join("steam"), ["730", "1174180"]));
        (state, http)
    }

    fn write_achievement_schema(state: &AppState) {
        fn kv(name: &str, value: &Value) -> Vec<u8> {
            let mut bytes = vec![if value.is_object() { 0 } else { 1 }];
            bytes.extend_from_slice(name.as_bytes());
            bytes.push(0);
            if let Some(object) = value.as_object() {
                for (key, value) in object { bytes.extend(kv(key, value)); }
                bytes.push(8);
            } else {
                bytes.extend_from_slice(value.as_str().unwrap().as_bytes());
                bytes.push(0);
            }
            bytes
        }
        let stats = state.with_achievements(|runtime| runtime.stats_dir()).unwrap();
        std::fs::create_dir_all(&stats).unwrap();
        let schema = json!({"stats":{"1":{"bits":{
            "0":{"name":"PLAY_CS2","display":{"name":{"brazilian":"Jogue CS2"}}},
            "1":{"name":"OTHER","display":{"name":{"brazilian":"Outra"}}},
            "2":{"name":"HIDDEN","display":{"name":{"brazilian":"Oculta"}},"hidden":"1"}
        }}}});
        std::fs::write(arcadia_achievements::schema_path(stats, "730"), kv("", &schema)).unwrap();
    }

    #[tokio::test]
    async fn achievements_get_reads_local_items_when_http_fails() {
        let (state, _) = achievements_state("offline", None, false);
        let dir = &state.data_dir;
        std::fs::write(
            dir.join("achievements.json"),
            r#"{"1174180":{"items":[{"apiname":"A","achieved":true,"unlock":1700000000}]}}"#,
        )
        .unwrap();
        let before = std::fs::read(dir.join("achievements.json")).unwrap();
        let items = dispatch_async(&state, &MockShell, "achievements:get", vec![json!("steam:1174180")])
            .await.unwrap();
        assert_eq!(items.as_array().unwrap().len(), 1);
        assert_eq!(items[0]["apiname"], "A");
        assert_eq!(items[0]["achieved"], true);
        assert_eq!(std::fs::read(dir.join("achievements.json")).unwrap(), before);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn achievements_get_merges_complete_bin_without_http_or_store_writes() {
        let (state, http) = achievements_state("bin", None, false);
        write_achievement_schema(&state);
        let path = state.data_dir.join("achievements.json");
        let before = r#"{"730":{"custom":42,"items":[{"apiname":"PLAY_CS2","block":1,"bit":0,"achieved":true,"unlock":123,"extra":"keep"}]}}"#;
        std::fs::write(&path, before).unwrap();
        let items = dispatch_async(&state, &MockShell, "achievements:get", vec![json!("steam:730")])
            .await.unwrap();
        assert_eq!(items.as_array().unwrap().len(), 3);
        assert_eq!(items[0]["apiname"], "PLAY_CS2");
        assert_eq!(items[0]["achieved"], true);
        assert_eq!(items[0]["unlock"], 123);
        assert_eq!(items[0]["extra"], "keep");
        assert!(items.as_array().unwrap()[1..].iter().all(|item| item["achieved"] == false));
        assert_eq!(http.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(std::fs::read_to_string(path).unwrap(), before);
        let _ = std::fs::remove_dir_all(&state.data_dir);
    }

    #[tokio::test]
    async fn achievements_get_keeps_non_steam_local_items_without_http() {
        let (state, http) = achievements_state("non-steam", None, false);
        std::fs::write(state.data_dir.join("achievements.json"),
            r#"{"uplay:42":{"items":[{"apiname":"A","achieved":true,"unlock":123}]}}"#).unwrap();
        let items = dispatch_async(&state, &MockShell, "achievements:get", vec![json!("uplay:42")])
            .await.unwrap();
        assert_eq!(items[0]["achieved"], true);
        assert_eq!(http.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&state.data_dir);
    }

    const ACHIEVEMENTS_SSR: &str = include_str!("../../arcadia-achievements/tests/fixtures/steam-achievements-ssr.html");

    #[tokio::test]
    async fn achievements_get_without_bin_or_unlocks_uses_account_scoped_catalog_and_cache() {
        let (state, http) = achievements_state("catalog", Some(ACHIEVEMENTS_SSR), false);
        *lock(&state.account) = Some("fixture".into());
        std::fs::write(state.data_dir.join("achievements.json"),
            r#"{"1174180":{"items":[{"apiname":"Achievement1","achieved":true}]}}"#).unwrap();
        let first = dispatch_async(&state, &MockShell, "achievements:get", vec![json!("steam:1174180")])
            .await.unwrap();
        let items = first.as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item["achieved"] == false && item["unlock"] == 0));
        let second = dispatch_async(&state, &MockShell, "achievements:get", vec![json!("1174180")])
            .await.unwrap();
        assert_eq!(first, second);
        assert_eq!(http.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        let account_dir = state.data_dir.join("contas/fixture");
        assert!(account_dir.join("achievements_store.json").exists());
        assert!(!account_dir.join("achievements.json").exists());
        assert!(!state.data_dir.join("achievements_store.json").exists());
        let _ = std::fs::remove_dir_all(&state.data_dir);
    }

    #[tokio::test]
    async fn achievements_get_merges_unlock_observed_during_http_without_polluting_cache() {
        let (state, _) = achievements_state("fresh-unlock", Some(ACHIEVEMENTS_SSR), true);
        std::fs::write(state.data_dir.join("achievements.json"),
            r#"{"1174180":{"items":[{"apiname":"Achievement1","achieved":false}]}}"#).unwrap();
        let items = dispatch_async(&state, &MockShell, "achievements:get", vec![json!("1174180")])
            .await.unwrap();
        assert_eq!(items.as_array().unwrap().len(), 2);
        assert_eq!(items[0]["achieved"], true);
        assert_eq!(items[0]["unlock"], 123);
        assert_eq!(items[0]["extra"], "keep");
        assert_eq!(items[1]["achieved"], false);
        let saved = read_json_object(&state.data_dir.join("achievements.json"));
        assert_eq!(saved["1174180"]["custom"], 42);
        assert_eq!(saved["1174180"]["items"].as_array().unwrap().len(), 1);
        let cache = read_json_object(&state.data_dir.join("achievements_store.json"));
        assert!(cache["1174180"]["items"].as_array().unwrap().iter().all(|item| item["achieved"] == false));
        let _ = std::fs::remove_dir_all(&state.data_dir);
    }

    #[test]
    fn achievements_boot_catch_up_populates_complete_schema_and_preserves_unlock() {
        let (state, http) = achievements_state("boot", None, false);
        write_achievement_schema(&state);
        std::fs::write(state.data_dir.join("achievements.json"),
            r#"{"730":{"custom":42,"items":[{"apiname":"PLAY_CS2","achieved":true,"unlock":123,"extra":"keep"}]}}"#).unwrap();
        let report = state.achievements_schemas_load();
        assert_eq!(report["ok"], true);
        assert_eq!(report["errors"], 0);
        let saved = read_json_object(&state.data_dir.join("achievements.json"));
        assert_eq!(saved["730"]["custom"], 42);
        let items = saved["730"]["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["apiname"], "PLAY_CS2");
        assert_eq!(items[0]["achieved"], true);
        assert_eq!(items[0]["extra"], "keep");
        assert_eq!(state.achievements_tick(), 0);
        assert_eq!(http.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&state.data_dir);
    }

    #[test]
    fn plugins_install_e_remove_seguem_a_semantica_do_electron() {
        // install ativa só se detectar o plugin; remove só desativa a flag.
        // Nenhum dos dois apaga arquivo do usuário.
        let dir = std::env::temp_dir().join(format!("arcadia-plugins-io-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        write_config_patch(&dir, &json!({"slssteam_path":dir.join("missing.so")})).unwrap();
        let state = AppState::new(dir.clone());

        // id vazio / desconhecido → erro claro, não pânico.
        let vazio = dispatch(&state, &MockShell, "plugins:install", vec![json!("")]).unwrap();
        assert_eq!(vazio["ok"], false);

        // `luatools-fixes` é flag local: ativa sem detecção.
        let on = dispatch(
            &state,
            &MockShell,
            "plugins:install",
            vec![json!("luatools-fixes")],
        )
        .unwrap();
        assert_eq!(on["ok"], true, "luatools deveria ativar: {on}");

        // remove desativa e não apaga nada.
        let off = dispatch(
            &state,
            &MockShell,
            "plugins:remove",
            vec![json!("luatools-fixes")],
        )
        .unwrap();
        assert_eq!(off["ok"], true, "remove deveria desativar: {off}");

        // `slssteam` sem o .so no sistema → install recusa (not_detected).
        // remove, ao contrário, sempre aceita: só limpa a flag.
        let sls = dispatch(
            &state,
            &MockShell,
            "plugins:install",
            vec![json!("slssteam")],
        )
        .unwrap();
        assert_eq!(
            sls["ok"], false,
            "slssteam sem arquivo não pode ativar: {sls}"
        );
        let sls_off = dispatch(
            &state,
            &MockShell,
            "plugins:remove",
            vec![json!("slssteam")],
        )
        .unwrap();
        assert_eq!(sls_off["ok"], true, "remove deve aceitar sempre: {sls_off}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plugins_refresh_detects_new_file_and_preserves_disabled_preference() {
        let dir=std::env::temp_dir().join(format!("arcadia-plugin-refresh-{}",std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file=dir.join("custom.so");
        write_config_patch(&dir,&json!({"slssteam_path":file})).unwrap();
        let state=AppState::new(dir.clone());
        let list=||dispatch(&state,&MockShell,"plugins:list",vec![]).unwrap();
        assert_eq!(list()["plugins"][0]["installed"],false);
        std::fs::write(&file,b"fixture").unwrap();
        assert_eq!(list()["plugins"][0]["installed"],true);
        assert_eq!(dispatch(&state,&MockShell,"plugins:disable",vec![json!("slssteam")]).unwrap()["ok"],true);
        assert_eq!(list()["plugins"][0]["enabled"],false);
        std::fs::remove_file(&file).unwrap();
        assert_eq!(list()["plugins"][0]["installed"],false);
        std::fs::write(&file,b"fixture").unwrap();
        let restored=list();
        assert_eq!(restored["plugins"][0]["installed"],true);
        assert_eq!(restored["plugins"][0]["enabled"],false);
        let _=std::fs::remove_dir_all(dir);
    }

    #[test]
    #[ignore="consulta somente leitura dos componentes locais da sessão atual"]
    fn plugins_live_detection_reports_actual_installation() {
        let state=AppState::new(arcadia_store::paths::resolve_data_dir());
        let list=dispatch(&state,&MockShell,"plugins:list",vec![]).unwrap();
        for id in ["slssteam","luatools-fixes"] {
            let item=list["plugins"].as_array().unwrap().iter().find(|item|item["id"]==id).unwrap();
            println!("LIVE_COMPONENT {id} installed={} enabled={}",item["installed"],item["enabled"]);
            assert_eq!(item["installed"],true,"componente instalado não foi reconhecido");
            let details=dispatch(&state,&MockShell,"plugins:get",vec![json!(id)]).unwrap();
            assert_eq!(details["plugin"]["installed"],item["installed"]);
            assert_eq!(details["plugin"]["enabled"],item["enabled"]);
        }
        let status=dispatch(&state,&MockShell,"store:status",vec![]).unwrap();
        assert_eq!(status["slssteam"],list["plugins"][0]["enabled"]);
        assert_eq!(status["luatools"],list["plugins"][1]["enabled"]);
    }

    #[test]
    fn plugins_list_and_invalid_register_use_envelopes() {
        let dir = std::env::temp_dir().join(format!("arcadia-plugins-ipc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());
        let list = dispatch(&state, &MockShell, "plugins:list", Vec::new()).unwrap();
        assert_eq!(list["ok"], true);
        assert!(list["plugins"].is_array());
        let registered = dispatch(
            &state,
            &MockShell,
            "plugins:register",
            vec![json!("C:/nao-existe-arcadia")],
        )
        .unwrap();
        assert_eq!(registered["ok"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_space_reports_existing_or_parent_path() {
        let state = state();
        let value = dispatch(
            &state,
            &MockShell,
            "app:diskSpace",
            vec![json!(std::env::temp_dir().join("arcadia-nao-existe-xyz"))],
        )
        .unwrap();
        assert_eq!(value["ok"], true, "diskSpace falhou: {value}");
        assert!(value["total"].as_f64().unwrap_or(0.0) > 0.0);
        assert!(value["free"].as_f64().unwrap_or(0.0) >= 0.0);
    }

    #[test]
    fn profile_stats_counts_library_games() {
        let dir = std::env::temp_dir().join(format!("arcadia-stats-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("library.json"),
            r#"{"version":1,"games":[{"id":"a","title":"A","playtime_minutes":90},{"id":"b","title":"B","playtime_minutes":30}]}"#,
        )
        .unwrap();
        let state = AppState::new(dir.clone());
        let value = dispatch(&state, &MockShell, "profile:stats", Vec::new()).unwrap();
        assert_eq!(value["jogos"], 2);
        assert_eq!(value["playtime_hours"], 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_game_add_validates_and_returns_library() {
        let dir = std::env::temp_dir().join(format!("arcadia-custom-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::new(dir.clone());

        let bad = dispatch(
            &state,
            &MockShell,
            "customgame:add",
            vec![json!({ "id": "Errado", "title": "x", "exe": "C:/g.exe" })],
        )
        .unwrap();
        assert_eq!(bad["ok"], false);

        let good = dispatch(
            &state,
            &MockShell,
            "customgame:add",
            vec![json!({
                "id": "custom:meu-jogo",
                "title": "Meu Jogo",
                "platform": "windows",
                "exe": "C:/Games/meu.exe"
            })],
        )
        .unwrap();
        assert_eq!(good["ok"], true);
        assert_eq!(good["games"][0]["id"], "custom:meu-jogo");
        assert_eq!(good["games"][0]["installed"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn profile_edits_require_session() {
        let state = state();
        let update = dispatch_async(
            &state,
            &MockShell,
            "account:updateProfile",
            vec![json!({ "display_name": "Zyon" })],
        )
        .await
        .unwrap();
        assert_eq!(update["ok"], false);
        assert_eq!(update["error"], "nao_logado");
        let avatar = dispatch_async(
            &state,
            &MockShell,
            "account:setAvatarBytes",
            vec![json!([1, 2, 3]), json!("image/png"), json!(".png")],
        )
        .await
        .unwrap();
        assert_eq!(avatar["ok"], false);
        assert_eq!(avatar["error"], "nao_logado");
        let avatar_path = dispatch_async(
            &state,
            &MockShell,
            "account:setAvatar",
            vec![json!("C:/nao-existe.png")],
        )
        .await
        .unwrap();
        assert_eq!(avatar_path["ok"], false);
        let background = dispatch_async(
            &state,
            &MockShell,
            "account:setBackground",
            vec![json!("C:/nao-existe.png"), json!("banner")],
        )
        .await
        .unwrap();
        assert_eq!(background["ok"], false);
    }

    #[tokio::test]
    async fn game_sysinfo_without_api_is_safe() {
        let state = state();
        let value = dispatch_async(
            &state,
            &MockShell,
            "game:sysinfo",
            vec![json!({ "id": "custom:x", "title": "Sem API" })],
        )
        .await
        .unwrap();
        assert_eq!(value["ok"], true);
        assert!(value.get("info").is_some());
    }

    #[tokio::test]
    async fn avatar_load_rejects_non_http() {
        let state = state();
        let value = dispatch_async(
            &state,
            &MockShell,
            "avatar:load",
            vec![json!("file:///etc/passwd")],
        )
        .await
        .unwrap();
        assert_eq!(value["ok"], false);
    }

    #[tokio::test]
    async fn hltb_without_api_returns_null() {
        let state = state();
        let value = dispatch_async(&state, &MockShell, "hltb:get", vec![json!("Half-Life")])
            .await
            .unwrap();
        assert!(value.is_null());
    }

    #[tokio::test]
    async fn sync_state_signed_out_is_zeroed() {
        let state = state();
        let value = dispatch_async(&state, &MockShell, "sync:state", Vec::new())
            .await
            .unwrap();
        assert!(value["lastPullAt"].is_null());
        assert!(value["lastSyncAt"].is_null());
        assert!(value["lastError"].is_null());
        assert_eq!(value["queueLen"], 0);
    }

    #[tokio::test]
    async fn sync_now_signed_out_reports_nao_logado() {
        let state = state();
        let value = dispatch_async(&state, &MockShell, "sync:now", Vec::new())
            .await
            .unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"], "nao_logado");
    }

    #[tokio::test]
    async fn account_status_signed_out_is_safe() {
        let state = state();
        let value = dispatch_async(&state, &MockShell, "account:status", Vec::new())
            .await
            .unwrap();
        assert!(value["session"].is_null());
        assert!(value["error"].is_null());
    }

    #[tokio::test]
    async fn sign_in_without_api_is_typed_error() {
        let state = state();
        let error = dispatch_async(
            &state,
            &MockShell,
            "account:signIn",
            vec![json!({ "username": "zyon", "password": "segredo" })],
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "api_unavailable");
    }

    #[test]
    fn set_mode_switches_state() {
        let state = state();
        dispatch(
            &state,
            &MockShell,
            "app:setMode",
            vec![Value::String("console".into())],
        )
        .unwrap();
        assert_eq!(state.mode(), "console");
        dispatch(
            &state,
            &MockShell,
            "app:setMode",
            vec![Value::String("desktop".into())],
        )
        .unwrap();
        assert_eq!(state.mode(), "desktop");
    }

    fn temp_case(tag: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!(
            "arcadia-library-enriched-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    fn fake_steam_home(home: &Path, appid: &str, state_flags: u64, with_folder: bool) {
        let primary = home.join(".steam").join("steam");
        let secondary = home.join("SteamLibrary");
        let primary_apps = primary.join("steamapps");
        let secondary_apps = secondary.join("steamapps");
        std::fs::create_dir_all(&primary_apps).unwrap();
        std::fs::write(
            primary_apps.join("libraryfolders.vdf"),
            format!(
                "\"libraryfolders\"\n{{\n\t\"0\"\n\t{{\n\t\t\"path\" \"{}\"\n\t}}\n\t\"1\"\n\t{{\n\t\t\"path\" \"{}\"\n\t}}\n}}\n",
                primary.display(),
                secondary.display()
            ),
        )
        .unwrap();
        std::fs::create_dir_all(&secondary_apps).unwrap();
        std::fs::write(
            secondary_apps.join(format!("appmanifest_{appid}.acf")),
            format!(
                "\"AppState\"\n{{\n\t\"appid\" \"{appid}\"\n\t\"StateFlags\" \"{state_flags}\"\n\t\"installdir\" \"Stardew Valley\"\n}}\n"
            ),
        )
        .unwrap();
        if with_folder {
            std::fs::create_dir_all(secondary_apps.join("common").join("Stardew Valley")).unwrap();
        }
    }

    #[test]
    fn library_get_enrichment_reads_acf_and_leaves_pending_untouched() {
        let base = temp_case("api");
        let data_dir = base.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let home = base.join("home");
        std::fs::create_dir_all(&home).unwrap();
        fake_steam_home(&home, "413150", 4, true);

        let pending_path = data_dir.join("pending_games.json");
        std::fs::write(
            &pending_path,
            serde_json::to_string(&json!([
                {
                    "id": "steam:413150", "title": "Stardew Valley", "launcher": "steam",
                    "launch_cmd": ["steam", "steam://rungameid/413150"],
                    "installed": false, "pendente": true, "playtime_minutes": 90,
                    "cover": "https://example.test/stardew.jpg"
                },
                {
                    "id": "steam:999999", "title": "Sem ACF", "launcher": "steam",
                    "launch_cmd": ["steam", "steam://rungameid/999999"], "installed": false
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            data_dir.join("custom_games.json"),
            serde_json::to_string(&json!([{
                "id": "custom:hero", "title": "Hero", "launcher": "custom",
                "installed": false, "exe": "/games/hero", "playtime_minutes": 7
            }]))
            .unwrap(),
        )
        .unwrap();

        let state = AppState::new(data_dir.clone());
        let games = read_library_enriched_from(&state, &home);
        let stardew = games
            .iter()
            .find(|game| game["id"] == "steam:413150")
            .expect("pending na resposta");
        assert_eq!(stardew["installed"], true, "ACF real não promoveu installed");
        assert_eq!(
            stardew["launch_cmd"],
            json!(["steam", "steam://rungameid/413150"])
        );
        assert_eq!(stardew["cover"], "https://example.test/stardew.jpg");
        assert!(stardew["playtime_minutes"].as_i64().unwrap() >= 90);
        let without_acf = games
            .iter()
            .find(|game| game["id"] == "steam:999999")
            .expect("jogo sem ACF continua na resposta");
        assert_eq!(without_acf["installed"], false);
        let custom = games
            .iter()
            .find(|game| game["id"] == "custom:hero")
            .expect("custom preservado");
        assert_eq!(custom["installed"], false);
        assert_eq!(custom["exe"], "/games/hero");

        let raw = std::fs::read_to_string(&pending_path).unwrap();
        let on_disk: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            on_disk[0]["installed"], false,
            "a resposta de library:get persistiu installed no pending"
        );
        let _ = std::fs::remove_dir_all(base);
    }

    /// Probe manual do testador: confere o Stardew Valley real instalado pela
    /// Steam. Só escreve num data_dir temporário; Steam e conta não são tocados.
    #[test]
    #[ignore = "probe real: exige Stardew Valley (413150) instalado na Steam local"]
    fn live_probe_library_get_recognizes_stardew_installed() {
        let data_dir = temp_case("live-probe");
        let pending_path = data_dir.join("pending_games.json");
        std::fs::write(
            &pending_path,
            serde_json::to_string(&json!([{
                "id": "steam:413150", "title": "Stardew Valley", "launcher": "steam",
                "launch_cmd": ["steam", "steam://rungameid/413150"],
                "installed": false, "pendente": true
            }]))
            .unwrap(),
        )
        .unwrap();

        let state = AppState::new(data_dir.clone());
        let value = dispatch(&state, &MockShell, "library:get", Vec::new()).unwrap();
        let stardew = value
            .as_array()
            .expect("library:get devolve lista")
            .iter()
            .find(|game| game["id"] == "steam:413150")
            .expect("pending apareceu na biblioteca");
        assert_eq!(stardew["installed"], true, "Steam real não reconhecida");
        assert_eq!(
            stardew["launch_cmd"],
            json!(["steam", "steam://rungameid/413150"])
        );

        let raw = std::fs::read_to_string(&pending_path).unwrap();
        let on_disk: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(on_disk[0]["installed"], false, "probe alterou o pending");

        let _ = std::fs::remove_dir_all(data_dir);
    }
}
