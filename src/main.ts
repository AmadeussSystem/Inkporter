import {
	Plugin, Notice, MarkdownView, Modal, App, Setting, PluginSettingTab,
	normalizePath, Platform, requestUrl, TextComponent
} from 'obsidian';
import { runLocalExtraction } from './onnxEngine';

// --- Interface Definitions ---
interface ProcessedImage { buffer: ArrayBuffer; fileName: string; }

// Fixed source for the local engine's model + WASM runtime files. The Inkporter repo
// itself hosts these (not user-configurable - the source won't change).
const LOCAL_ENGINE_ASSETS_BASE_URL = 'https://github.com/AmadeussSystem/Inkporter/releases/download/4.0.0/';

interface InkporterSettings {
	outputDirectory: string;
	fileNameTemplate: string;
	maxWidth: number;
	maxHeight: number;
	apiServerUrl: string;
	aiExtractionSensitivity: number;
	pythonServerDirectory: string;
	targetHardware: string;
	cleanupStrength: number;
	paperType: string;
	autoStartOnExtract: boolean;
	autoStartOnLoad: boolean;
	engineVersion: string;      // kept for migration only; use localEngineMethod/serverModel
	localEngineMethod: string;  // 'local' | 'server'
	serverModel: string;        // 'auto' | 'v4' | 'v3' (only when localEngineMethod=server)
	// 'local' engine asset download base URL.
	// The user must create a GitHub Release at AmadeussSystem/Inkporter (tag e.g. v4-local-engine)
	// and upload these four files as release assets:
	//   inkporter_model_v4_int8_static_qdq.onnx  (~6.75 MB)
	//   ort.wasm.min.js                            (~363 KB)
	//   ort-wasm-simd-threaded.wasm               (~14.16 MB)
	//   ort-wasm-simd-threaded.mjs                (~24 KB)
	// then paste the base download URL here, e.g.:
	//   https://github.com/AmadeussSystem/Inkporter/releases/download/v4-local-engine/
	localEngineAssetBaseUrl: string;
}

const DEFAULT_SETTINGS: InkporterSettings = {
	outputDirectory: 'FieldNotes',
	fileNameTemplate: 'ink-{date}-{shortId}',
	maxWidth: 0,
	maxHeight: 0,
	apiServerUrl: 'http://127.0.0.1:8000',
	aiExtractionSensitivity: 20, // measured default: F1 84.50% vs 83.96% at 50, +1.98pp precision, see training/v4/runs/v4_main/sensitivity_sweep_results.md
    pythonServerDirectory: '',
    targetHardware: 'auto',
	cleanupStrength: 50,
	paperType: 'auto',
	autoStartOnExtract: true,
	autoStartOnLoad: false,
	engineVersion: 'auto',
	localEngineMethod: 'local',
	serverModel: 'auto',
	localEngineAssetBaseUrl: '', // kept for back-compat load only; download URL is now the fixed LOCAL_ENGINE_ASSETS_BASE_URL constant
};

// --- Plugin Class ---
export default class Inkporter extends Plugin {
	settings: InkporterSettings;
    activeServerProcess: any = null;
    serverStatus: 'STOPPED' | 'STARTING' | 'RUNNING' | 'ERROR' = 'STOPPED';
    settingsTab: InkporterSettingsTab;

	async onload() {
		await this.loadSettings();
        const ribbonIconEl = this.addRibbonIcon('scissors', 'Inkporter: Extract Image from File', (evt: MouseEvent) => {
			this.runImageProcessing(true);
		});
		ribbonIconEl.addClass('inkporter-ribbon-class');

		this.addCommand({
			id: 'inkporter',
			name: Platform.isMobile ? 'Process image from file/clipboard' : 'Process neural extraction from clipboard',
			callback: async () => { this.runImageProcessing(false); }
		});
		this.addCommand({
			id: 'inkporter-file-picker',
			name: 'Process neural extraction from file',
            hotkeys: [{ modifiers: ["Mod", "Alt"], key: "I" }],
			callback: async () => { this.runImageProcessing(true); }
		});
		this.addCommand({
            id: 'inkporter-start-server',
            name: 'Start Local Neural API Server',
            callback: () => { this.startNeuralServer(); }
        });
		this.settingsTab = new InkporterSettingsTab(this.app, this);
		this.addSettingTab(this.settingsTab);
        
        this.registerEvent(this.app.workspace.on('quit', () => this.stopNeuralServer()));

        if (this.settings.autoStartOnLoad && !Platform.isMobile) {
            this.app.workspace.onLayoutReady(() => { this.ensureServerReady(true); });
        }
	}
    

	// ------ Local engine asset downloader ---------------------------------------------------------------------------------------------------------------------------
	// Files that must be present in the plugin directory for the local engine:
	//   inkporter_model_v4_int8_static_qdq.onnx  --- the quantised inference model
	//   ort.wasm.min.js                            --- onnxruntime-web JS bundle
	//   ort-wasm-simd-threaded.wasm               --- WASM binary (loaded via wasmBinary trick)
	//   ort-wasm-simd-threaded.mjs                --- WASM glue module (loaded via dynamic import)
	//
	// The user must host these files at localEngineAssetBaseUrl. Steps:
	//   1. Create a GitHub Release on AmadeussSystem/Inkporter, tag e.g. v4-local-engine
	//   2. Upload the four files above as release assets
	//   3. Paste the base URL in Settings > Inkporter > Local Engine Assets URL
	//      e.g. https://github.com/AmadeussSystem/Inkporter/releases/download/v4-local-engine/
	static LOCAL_ASSETS = [
		'inkporter_model_v4_int8_static_qdq.onnx',
		'ort.wasm.min.js',
		'ort-wasm-simd-threaded.wasm',
		'ort-wasm-simd-threaded.mjs',
	];

	public localAssetsStatus(): { present: string[]; missing: string[] } {
		if (Platform.isMobile) return { present: [], missing: Inkporter.LOCAL_ASSETS.slice() };
		try {
			const path = require('path') as typeof import('path');
			const fs   = require('fs')   as typeof import('fs');
			const basePath: string = (this.app.vault.adapter as any).getBasePath?.() ?? '';
			const dir = path.join(basePath, this.manifest.dir ?? '.obsidian/plugins/inkporter');
			const present: string[] = [], missing: string[] = [];
			for (const f of Inkporter.LOCAL_ASSETS) {
				(fs.existsSync(path.join(dir, f)) ? present : missing).push(f);
			}
			return { present, missing };
		} catch { return { present: [], missing: Inkporter.LOCAL_ASSETS.slice() }; }
	}

	public async ensureLocalEngineAssets(onProgress?: (msg: string) => void): Promise<void> {
		if (Platform.isMobile) throw new Error('Local engine requires desktop (Node fs not available on mobile).');

		const baseUrl = LOCAL_ENGINE_ASSETS_BASE_URL;
		const path = require('path') as typeof import('path');
		const fs   = require('fs')   as typeof import('fs');
		const basePath: string = (this.app.vault.adapter as any).getBasePath?.() ?? '';
		const dir = path.join(basePath, this.manifest.dir ?? '.obsidian/plugins/inkporter');

		const { missing } = this.localAssetsStatus();
		if (missing.length === 0) { onProgress?.('All local engine files already present.'); return; }

		onProgress?.(`Inkporter: first-time setup - downloading local engine files (~21 MB, one-time)...`);

		for (let i = 0; i < missing.length; i++) {
			const filename = missing[i];
			const url = baseUrl + filename;
			onProgress?.(`[${i + 1}/${missing.length}] ${filename}...`);
			try {
				const resp = await requestUrl({ url, method: 'GET', throw: true });
				if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
				const dest = path.join(dir, filename);
				fs.writeFileSync(dest, Buffer.from(resp.arrayBuffer));
				const kb = Math.round(resp.arrayBuffer.byteLength / 1024);
				onProgress?.(`[${i + 1}/${missing.length}] ${filename} (done) (${kb} KB)`);
			} catch (e: any) {
				const status = e?.status ?? e?.response?.status;
				if (status === 404) {
					throw new Error(
						`Inkporter: could not download the local engine files yet (the release may not be published). ` +
						`You can switch to "Python server" in Settings -> Inkporter, or try again later.`
					);
				}
				throw new Error(
					`Inkporter: could not download the local engine files (network error on ${filename}: ${e?.message ?? e}). ` +
					`You can switch to "Python server" in Settings -> Inkporter, or try again later.`
				);
			}
		}
		onProgress?.('Setup complete, extracting...');
	}

    async onunload() {
        this.stopNeuralServer();
    }

    // --- Server readiness (issue #6: one-step workflow) ---
    private serverBaseUrl(): string {
        let u = this.settings.apiServerUrl.trim().replace(/\/$/, "");
        if (u.endsWith("/extract")) u = u.substring(0, u.length - 8);
        return u;
    }

    private isLocalServer(): boolean {
        try {
            const host = new URL(this.serverBaseUrl()).hostname;
            return host === '127.0.0.1' || host === 'localhost' || host === '0.0.0.0' || host === '::1';
        } catch { return false; }
    }

    /** True if an Inkporter engine answers on the configured URL. */
    public async pingServer(timeoutMs = 1500): Promise<boolean> {
        const probe = requestUrl({ url: `${this.serverBaseUrl()}/health`, method: 'GET', throw: false })
            .then(r => r.status === 200).catch(() => false);
        const timeout = new Promise<boolean>(res => setTimeout(() => res(false), timeoutMs));
        return Promise.race([probe, timeout]);
    }

    private readyPromise: Promise<boolean> | null = null;

    /**
     * Makes sure the engine is up. If it is not running and the URL is local,
     * boots it and waits until /health answers. Safe to call concurrently.
     */
    public async ensureServerReady(quiet = false): Promise<boolean> {
        if (await this.pingServer()) {
            if (this.serverStatus !== 'RUNNING') { this.serverStatus = 'RUNNING'; this.settingsTab?.display(); }
            return true;
        }
        if (Platform.isMobile || !this.isLocalServer()) return false;
        if (this.readyPromise) return this.readyPromise;

        this.readyPromise = (async () => {
            if (!this.activeServerProcess) this.startNeuralServer(quiet);
            const notice = quiet ? null : new Notice('Inkporter: starting the engine (first launch can take ~10-30 s)...', 0);
            const deadline = Date.now() + 120000;
            try {
                while (Date.now() < deadline) {
                    if (this.serverStatus === 'ERROR' && !this.activeServerProcess) return false;
                    if (await this.pingServer()) {
                        this.serverStatus = 'RUNNING';
                        this.settingsTab?.display();
                        return true;
                    }
                    await new Promise(r => setTimeout(r, 700));
                }
                return false;
            } finally {
                notice?.hide();
                this.readyPromise = null;
            }
        })();
        return this.readyPromise;
    }

    // --- Neural Server Launcher ---
    public startNeuralServer(quiet = false) {
        if (Platform.isMobile) {
            new Notice("Server cannot be hosted natively on iOS/Android."); return; 
        }
        try {
            const { spawn } = require('child_process');
            const path = require('path');
            const fs = require('fs');

            let cwdPath = this.settings.pythonServerDirectory.trim();
            const basePath = (this.app.vault.adapter as any).getBasePath?.() || '';

            if (!cwdPath) {
                if (!basePath) { new Notice("Error: Cannot resolve working directory."); return; }
                cwdPath = path.join(basePath, this.manifest.dir, 'engine');
            }
            
            const isWin = process.platform === "win32";
            let executable = 'python';
            const venvPath = path.join(cwdPath, '.venv');
            if (fs.existsSync(venvPath)) {
                executable = isWin ? path.join(venvPath, 'Scripts', 'python.exe') : path.join(venvPath, 'bin', 'python');
            }
            
            if (this.activeServerProcess) {
                new Notice("Neural API Server is already running!"); return;
            }
            
            this.serverStatus = 'STARTING';
            this.settingsTab?.display();
            if (!quiet) new Notice(`Inkporter: Spinning up Neural Server in ${cwdPath}...`);
            this.activeServerProcess = spawn(executable, ['-m', 'uvicorn', 'inkporter_server:app', '--host', '0.0.0.0', '--port', '8000'], { cwd: cwdPath });
            
            this.activeServerProcess.stdout?.on('data', (data: any) => {
                const msg = data.toString();
                console.log("[Neural Core]: ", msg);
                if (msg.includes("Application startup complete") || msg.includes("Uvicorn running on")) {
                    this.serverStatus = 'RUNNING';
                    this.settingsTab?.display();
                    if (!quiet) new Notice("Neural API Server Online and Ready!", 5000);
                }
            });
            this.activeServerProcess.stderr?.on('data', (data: any) => { 
                const msg = data.toString();
                if (msg.includes("Application startup complete") || msg.includes("Uvicorn running on")) {
                    console.log("[Neural Core]: ", msg);
                    this.serverStatus = 'RUNNING';
                    this.settingsTab?.display();
                    if (!quiet) new Notice("Neural API Server Online and Ready!", 5000);
                } else {
                    console.warn("[Neural Core Warning]: ", msg); 
                    if (msg.toLowerCase().includes("error") || msg.toLowerCase().includes("failed") || msg.toLowerCase().includes("exception")) {
                        this.serverStatus = 'ERROR';
                        this.settingsTab?.display();
                    }
                }
            });
            this.activeServerProcess.on('close', (code: number) => {
                this.activeServerProcess = null;
                if (this.serverStatus !== 'STOPPED') this.serverStatus = 'ERROR';
                this.settingsTab?.display();
            });
            this.activeServerProcess.on('error', (err: any) => { 
                console.error(err); 
                this.activeServerProcess = null;
                this.serverStatus = 'ERROR';
                this.settingsTab?.display();
                new Notice(`Error launching server: ${err.message}`); 
            });
        } catch (e) {
            console.error(e);
            this.serverStatus = 'ERROR';
            this.settingsTab?.display();
            new Notice("Failed to launch child process. Are you in a restricted environment?");
        }
    }
    
    public stopNeuralServer() {
        if (this.activeServerProcess) {
            try {
                if (process.platform === 'win32') {
                    const { exec } = require('child_process');
                    exec(`taskkill /pid ${this.activeServerProcess.pid} /T /F`);
                } else {
                    this.activeServerProcess.kill('SIGINT');
                }
                this.activeServerProcess = null;
                this.serverStatus = 'STOPPED';
                this.settingsTab?.display();
                new Notice("Neural API Server Stopped.");
            } catch (e) { console.error(e); }
        }
    }

	// --- Image Processing Methods ---
	public async installEngine() {
        if (Platform.isMobile) { new Notice("Installation is Desktop-only."); return; }
        
        const { exec } = require('child_process');
        const path = require('path');
        const fs = require('fs');

        const basePath = (this.app.vault.adapter as any).getBasePath?.();
        if (!basePath) return new Notice("Failed to resolve vault path");
        
        const engineDir = path.join(basePath, this.manifest.dir, 'engine');
        if (!fs.existsSync(engineDir)) {
            fs.mkdirSync(engineDir, { recursive: true });
        }

        const isWin = process.platform === "win32";
        const target = this.settings.targetHardware;

        const launchNativeTerminal = (torchArgs: string) => {
            if (isWin) {
                const batPath = path.join(engineDir, "install_engine.bat");
                const batContent = `@echo off
echo ========================================================
echo INKPORTER NEURAL ENGINE INSTALLER
echo ========================================================
echo.
echo Step 1: Downloading Neural Framework from GitHub...
curl -L -o inkporter_server.py https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/inkporter_server.py
curl -L -o ink_cleanup.py https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/ink_cleanup.py
curl -L -o requirements.txt https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/requirements.txt
if not exist inkporter_model_best.pth curl -L -O https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/inkporter_model_best.pth
if not exist inkporter_model_v4.pth curl -L -o inkporter_model_v4.pth https://github.com/AmadeussSystem/Inkporter/releases/download/4.0.0/inkporter_model_v4.pth
if %errorlevel% neq 0 (
    echo [ERROR] Failed to download neural binaries from GitHub.
    pause
    exit /b %errorlevel%
)
echo.
echo Step 2: Creating python environment (.venv) with Global inherit...
if not exist .venv (
    python -m venv .venv --copies --system-site-packages
    if %errorlevel% neq 0 (
        echo [ERROR] Failed to create .venv. 
        echo Ensure Python 3.9+ is installed and on your system PATH.
        pause
        exit /b %errorlevel%
    )
) else (
    echo [.venv already exists, skipping creation...]
)
echo.
echo [Diagnostics]
call .venv\\Scripts\\python.exe -c "import sys; print('Python Version:', sys.version)"
call .venv\\Scripts\\python.exe -c "import struct; print('Architecture:', struct.calcsize('P') * 8, 'bit')"
echo.
echo Step 2: Downloading PyTorch and API Dependencies...
call .venv\\Scripts\\python.exe -m pip install --upgrade pip
call .venv\\Scripts\\pip install torch torchvision torchaudio ${torchArgs}
if %errorlevel% neq 0 (
    echo [ERROR] PyTorch installation failed.
    pause
    exit /b %errorlevel%
)
call .venv\\Scripts\\pip install -r requirements.txt
if %errorlevel% neq 0 (
    echo [ERROR] FastAPI requirements failed.
    pause
    exit /b %errorlevel%
)
echo.
echo ========================================================
echo SUCCESS! INKPORTER ENGINE FULLY DEPLOYED!
echo You may safely close this window and start the server!
echo ========================================================
pause
`;
                fs.writeFileSync(batPath, batContent);
                exec(`start "" "${batPath}"`, { cwd: engineDir });
                new Notice("Engine Installer launched in a separate OS Terminal window!");
            } else {
                const shPath = path.join(engineDir, "install_engine.sh");
                const shContent = `#!/bin/bash
echo "========================================================"
echo "INKPORTER NEURAL ENGINE INSTALLER"
echo "========================================================"
echo ""
echo "Step 1: Downloading Neural Framework from GitHub..."
curl -L -o inkporter_server.py https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/inkporter_server.py
curl -L -o ink_cleanup.py https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/ink_cleanup.py
curl -L -o requirements.txt https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/requirements.txt
if [ ! -f "inkporter_model_best.pth" ]; then curl -L -O https://raw.githubusercontent.com/AmadeussSystem/Inkporter/master/engine/inkporter_model_best.pth; fi
if [ ! -f "inkporter_model_v4.pth" ]; then curl -L -o inkporter_model_v4.pth https://github.com/AmadeussSystem/Inkporter/releases/download/4.0.0/inkporter_model_v4.pth; fi
if [ $? -ne 0 ]; then
    echo "[ERROR] Failed to download neural binaries."
    read -p "Press Enter to close..."
    exit 1
fi
echo ""
echo "Step 2: Creating python environment (.venv) with Global inherit..."
if [ ! -d ".venv" ]; then
    python3 -m venv .venv --system-site-packages
    if [ $? -ne 0 ]; then
        echo "[ERROR] Failed to create .venv."
        echo "Ensure Python 3.9+ is installed."
        read -p "Press Enter to close..."
        exit 1
    fi
else
    echo "[.venv already exists, skipping creation...]"
fi
echo ""
echo "[Diagnostics]"
.venv/bin/python -c "import sys; print('Python Version:', sys.version)"
.venv/bin/python -c "import struct; print('Architecture:', struct.calcsize('P') * 8, 'bit')"
echo ""
echo "Step 2: Downloading PyTorch and API Dependencies..."
source .venv/bin/activate
pip install --upgrade pip
pip install torch torchvision torchaudio ${torchArgs}
if [ $? -ne 0 ]; then
    echo "[ERROR] PyTorch installation failed."
    read -p "Press Enter to close..."
    exit 1
fi
pip install -r requirements.txt
if [ $? -ne 0 ]; then
    echo "[ERROR] FastAPI requirements failed."
    read -p "Press Enter to close..."
    exit 1
fi
echo ""
echo "========================================================"
echo "SUCCESS! INKPORTER ENGINE FULLY DEPLOYED!"
echo "You may safely close this window and start the server!"
echo "========================================================"
read -p "Press Enter to close..."
`;
                fs.writeFileSync(shPath, shContent);
                fs.chmodSync(shPath, '755');
                if (process.platform === 'darwin') {
                    exec(`open -a Terminal.app "${shPath}"`, { cwd: engineDir });
                } else {
                    exec(`x-terminal-emulator -e bash "${shPath}"`, { cwd: engineDir });
                }
                new Notice("Engine Installer launched in a separate OS Terminal window!");
            }
        };

        if (target === 'nvidia' || target === 'auto') {
            exec('nvidia-smi', (smiErr: any, stdout: string) => {
                if (!smiErr) {
                    let torchArgs = "--extra-index-url https://download.pytorch.org/whl/cu121";
                    const match = stdout.match(/CUDA Version:\s*(\d+\.\d+)/);
                    if (match && match[1]) {
                        const ver = parseFloat(match[1]);
                        if (ver < 12.1) {
                            torchArgs = "--extra-index-url https://download.pytorch.org/whl/cu118";
                        }
                    }
                    launchNativeTerminal(torchArgs);
                } else if (target === 'auto' && process.platform === 'darwin') {
                    launchNativeTerminal("");
                } else {
                    if (target === 'nvidia') {
                        launchNativeTerminal("--extra-index-url https://download.pytorch.org/whl/cu121");
                    } else {
                        launchNativeTerminal("--extra-index-url https://download.pytorch.org/whl/cpu");
                    }
                }
            });
        } else if (target === 'mac') {
            launchNativeTerminal("");
        } else if (target === 'cpu') {
            launchNativeTerminal("--index-url https://download.pytorch.org/whl/cpu");
        }
    }

	private async runImageProcessing(forceFilePicker: boolean = false) {
		try {
			let p: ProcessedImage | null = null;
			new Notice('Inkporter: Submitting to Neural API...', 2000);
			if (forceFilePicker || Platform.isMobile) {
				this.promptForFileAndProcess();
			} else {
				p = await this.processClipboardContent();
				if (p) { this.showPreviewAndSave(p); }
			}
		} catch (e) { this.handleError(e); }
	}
	private promptForFileAndProcess(): void {
		const i = document.createElement('input');
		i.type = 'file';
		i.accept = 'image/*';
		i.onchange = async (e) => {
			const f = (e.target as HTMLInputElement).files?.[0];
			if (!f) { new Notice('No file selected.'); i.remove(); return; }
			try {
				const hw = this.settings.targetHardware;
                const msg = hw === 'cpu' ? "Extracting Ink... (This may take 3-5 seconds on CPU)" : "Extracting Ink... (Hardware Accelerated)";
                new Notice(msg, 4000);
                
                const b = await this.readFileAsArrayBuffer(f);
				const p = await this.processImage(b, f.name);
				if (p) { this.showPreviewAndSave(p); }
				else { new Notice('Inkporter: Neural Processing failed.'); }
			} catch (err) { this.handleError(err); } finally { i.remove(); }
		};
		document.body.appendChild(i);
		i.style.display = 'none';
		i.click();
	}
	private readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
		return new Promise((res, rej) => {
			const r = new FileReader();
			r.onload = () => {
				if (r.result instanceof ArrayBuffer) { res(r.result); }
				else { rej(new Error('Read failed')); }
			};
			r.onerror = (e) => { rej(e); };
			r.readAsArrayBuffer(file);
		});
	}
	private async processClipboardContent(): Promise<ProcessedImage | null> {
		try {
			const items = await navigator.clipboard.read();
			let sawImage = false;
			let lastError: any = null;
			for (const item of items) {
				for (const type of item.types) {
					if (type.startsWith('image/')) {
						sawImage = true;
						try {
							const blob = await item.getType(type);
							const hint = type.split('/')[1] || 'png';
							const hw = this.settings.targetHardware;
                            const msg = hw === 'cpu' ? "Extracting Ink... (This may take 3-5 seconds on CPU)" : "Extracting Ink... (Hardware Accelerated)";
                            new Notice(msg, 4000);
							const res = await this.processImage(await blob.arrayBuffer(), `clipboard-image.${hint}`);
							if (!res) new Notice('Inkporter: API fetch failed.');
							return res;
						} catch (e) {
							// An image WAS on the clipboard but extraction failed - surface the real
							// error instead of falling through to "No image found on clipboard."
							console.error(`Clipboard image extraction failed (${type}):`, e);
							lastError = e;
							continue;
						}
					}
				}
			}
			if (sawImage) {
				// Real failure: image present but every extraction attempt threw
				throw (lastError instanceof Error ? lastError : new Error(String(lastError ?? 'extraction failed')));
			}
			new Notice('No image found on clipboard.');
			return null;
		} catch (e) {
			if (e instanceof DOMException && /denied|secure/i.test(e.name)) { new Notice('Clipboard access denied.'); }
			else if (e instanceof DOMException && e.name === 'NotFoundError') { new Notice('No image found.'); }
			else { this.handleError(e); }
			return null;
		}
	}
	private async processImage(buffer: ArrayBuffer, originalFileName: string = 'processed-image.png'): Promise<ProcessedImage | null> {
		return new Promise(async (resolve, reject) => {
			if (!buffer || buffer.byteLength === 0) return reject(new Error("Input empty."));

            // ------ Local ONNX engine path (no Python server required) ------------------------------------
            if (this.settings.localEngineMethod === 'local') {
                if (Platform.isMobile) {
                    return reject(new Error('Local engine is not supported on mobile (requires Node fs for WASM loading).'));
                }
                // Auto-download on first use: don't make the user hunt for a settings button.
                const { missing: missingAssets } = this.localAssetsStatus();
                let setupNotice: Notice | null = null;
                if (missingAssets.length > 0) {
                    setupNotice = new Notice('Inkporter: first-time setup - downloading local engine files (~21 MB, one-time)...', 0);
                    try {
                        await this.ensureLocalEngineAssets((msg) => {
                            setupNotice?.setMessage(msg.startsWith('Inkporter:') ? msg : 'Inkporter: ' + msg);
                        });
                    } catch (e: any) {
                        setupNotice.hide();
                        return reject(new Error(e?.message ?? String(e)));
                    }
                }
                setupNotice?.hide();
                const statusNotice = new Notice('Local engine: loading...', 0);
                try {
                    const path = require('path') as typeof import('path');
                    const basePath: string = (this.app.vault.adapter as any).getBasePath?.() ?? '';
                    const pluginDir = path.join(basePath, this.manifest.dir ?? '.obsidian/plugins/inkporter');
                    const pngBuffer = await runLocalExtraction(
                        buffer,
                        pluginDir,
                        this.settings.aiExtractionSensitivity,
                        (msg: string) => { statusNotice.setMessage('Inkporter: ' + msg); }
                    );
                    return resolve({ buffer: pngBuffer, fileName: this.generateFileName() });
                } catch (e: any) {
                    return reject(new Error(`Local engine failed: ${e?.message ?? e}`));
                } finally {
                    statusNotice.hide();
                }
            }
            
            // Pre-process local bounding/scale before handing off to server to shave bandwidth
            const blob = new Blob([buffer]);
            const url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = async () => {
                URL.revokeObjectURL(url);
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');
                if (!ctx) return reject(new Error('No Canvas Context'));
                let cw = img.width, ch = img.height;
                const { maxWidth, maxHeight } = this.settings;
                let tw = cw, th = ch, resize = false;
                if (maxWidth > 0 && cw > maxWidth) { tw = maxWidth; th = Math.round(ch * (maxWidth / cw)); resize = true; }
                if (maxHeight > 0 && th > maxHeight) { const hr = maxHeight / th; th = maxHeight; tw = Math.round(tw * hr); resize = true; }
                canvas.width = tw; canvas.height = th;
                ctx.drawImage(img, 0, 0, tw, th);
                
                canvas.toBlob(async (b) => {
                    if (!b) return reject(new Error('Blob encode failed'));
                    try {
                        const localBuf = await b.arrayBuffer();
                        if (this.settings.autoStartOnExtract) {
                            const ready = await this.ensureServerReady();
                            if (!ready) {
                                return reject(new Error(this.isLocalServer()
                                    ? 'Could not start the Inkporter engine. Open Settings > Inkporter and check the engine install / console log.'
                                    : `Inkporter engine at ${this.serverBaseUrl()} is not reachable.`));
                            }
                        }
                        const serverUrl = this.serverBaseUrl();
                        const q = new URLSearchParams({
                            sensitivity: String(this.settings.aiExtractionSensitivity),
                            cleanup: String(this.settings.cleanupStrength),
                            paper: this.settings.paperType,
                            engine: this.settings.serverModel
                        });
                        const targetUrl = `${serverUrl}/extract?${q.toString()}`;
                        
                        const response = await requestUrl({
                            url: targetUrl,
                            method: 'POST',
                            body: localBuf,
                            contentType: 'application/octet-stream',
                            throw: true
                        });
                        resolve({ buffer: response.arrayBuffer, fileName: this.generateFileName() });
                        
                    } catch (apiErr: any) {
                        console.error("API Integration failed:", apiErr);
                        let m = `Failed to reach Neural API. Is the Python Server running?`;
                        if (apiErr.status === 404) m += " (404 Error: Incorrect URL)";
                        if (apiErr.status === 500) m += " (500 Error: Server Exception)";
                        reject(new Error(m));
                    }
                }, "image/png");
            };
            img.onerror = (e) => reject(new Error("Failed to decode clipboard image into canvas"));
            img.src = url;
		});
	}
	private showPreviewAndSave(processed: ProcessedImage) {
		new PreviewModal(this.app, processed, (c, croppedBuffer) => { 
            if (c) {
                if (croppedBuffer) {
                    this.saveAndInsertImage({ buffer: croppedBuffer, fileName: processed.fileName });
                } else {
                    this.saveAndInsertImage(processed);
                }
            }
        }).open();
	}
	private generateFileName(): string {
		const n = new Date();
		const ds = `${n.getFullYear()}${String(n.getMonth() + 1).padStart(2, '0')}${String(n.getDate()).padStart(2, '0')}`;
		const sid = crypto.randomUUID().slice(0, 8);
		const st = (this.settings.fileNameTemplate || DEFAULT_SETTINGS.fileNameTemplate).replace(/[/\\?%*:|"<>]/g, '-');
		return st.replace('{timestamp}', Date.now().toString()).replace('{date}', ds).replace('{shortId}', sid).replace('{uuid}', crypto.randomUUID());
	}
	private async saveAndInsertImage(image: ProcessedImage) {
		try {
			const od = normalizePath(this.settings.outputDirectory || DEFAULT_SETTINGS.outputDirectory);
			const fn = image.fileName || this.generateFileName();
			const fp = normalizePath(`${od}/${fn}.png`);
			if (!(await this.app.vault.adapter.exists(od))) {
				await this.app.vault.createFolder(od);
				new Notice(`Created dir: ${od}`);
			}
			await this.app.vault.adapter.writeBinary(fp, image.buffer);
			new Notice(`Neural Extraction Saved: ${fp}`);
			const v = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (v && v.file) {
				const e = v.editor;
				const f = this.app.vault.getFileByPath(fp);
				if (f) {
					let lt = this.app.fileManager.generateMarkdownLink(f, v.file.path);
                    if (!lt.startsWith('!')) lt = '!' + lt;
					e.replaceSelection(lt);
				}
			}
		} catch (e) { this.handleError(e); }
	}

	private handleError(error: unknown) {
		const m = error instanceof Error ? error.message : 'Unknown error';
		new Notice(`Inkporter Error: ${m}`, 10000);
		console.error("Inkporter Error:", error);
	}
	async loadSettings() {
		const saved: any = await this.loadData() ?? {};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
		// Migration: derive localEngineMethod/serverModel from old flat engineVersion if not yet set
		if (!saved.localEngineMethod && saved.engineVersion) {
			const ev = saved.engineVersion ?? 'auto';
			if (ev === 'local') {
				this.settings.localEngineMethod = 'local';
				this.settings.serverModel = 'auto';
			} else {
				this.settings.localEngineMethod = 'server';
				this.settings.serverModel = (ev === 'v3' || ev === 'v4') ? ev : 'auto';
			}
		}
	}
	async saveSettings() { await this.saveData(this.settings); }
}

// --- Preview Modal with Interactive Cropper ---
class PreviewModal extends Modal {
	private url: string | null = null;
    private img: HTMLImageElement | null = null;
    
    // Cropper state
    private isDragging = false;
    private mStartX = 0; private mStartY = 0;
    private mCurrX = 0; private mCurrY = 0;
    private cropBox: {x: number, y: number, w: number, h: number} | null = null;
    
    private canvas: HTMLCanvasElement;
    private ctx: CanvasRenderingContext2D | null = null;

	constructor(app: App, private originalImage: ProcessedImage, private callback: (confirmed: boolean, croppedBuffer: ArrayBuffer | null) => void) {
		super(app);
	}
	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('Inkporter-modal');
        contentEl.createEl('style', {text: `
            .Inkporter-modal { max-width: 90vw !important; max-height: 90vh !important; }
            .ip-canvas-container { 
                position: relative; margin-top: 10px; border: 2px solid var(--background-modifier-border);
                border-radius: 4px; cursor: crosshair; overflow: hidden;
                /* Light Checkerboard background so black ink is visible */
                background-image: linear-gradient(45deg, #ccc 25%, transparent 25%),
                                  linear-gradient(135deg, #ccc 25%, transparent 25%),
                                  linear-gradient(45deg, transparent 75%, #ccc 75%),
                                  linear-gradient(135deg, transparent 75%, #ccc 75%);
                background-size: 20px 20px;
                background-position: 0 0, 10px 0, 10px -10px, 0px 10px;
                background-color: #eee;
            }
            .ip-canvas { display: block; width: 100%; height: auto; max-height: 60vh; }
        `});
        
		contentEl.createEl('h2', { text: 'Extraction Preview (Click & Drag to Crop)' });
        
		if (!this.originalImage.buffer || this.originalImage.buffer.byteLength === 0) {
			contentEl.createEl('p', { text: 'Preview Error: Empty Buffer' });
			new Setting(contentEl).addButton(b => b.setButtonText('Close').onClick(() => { this.callback(false, null); this.close(); }));
			return;
		}
		try {
			this.url = URL.createObjectURL(new Blob([this.originalImage.buffer], { type: 'image/png' }));
            this.img = new Image();
            this.img.onload = () => this.setupCanvas();
            this.img.onerror = () => { contentEl.createEl('p', { text: 'Failed to decode neural image payload.'}); }
            this.img.src = this.url;
            
            const cc = contentEl.createDiv({ cls: 'ip-canvas-container' });
            this.canvas = cc.createEl('canvas', { cls: 'ip-canvas' });
            this.ctx = this.canvas.getContext('2d');
            
			new Setting(contentEl)
                .addButton(b => b.setButtonText('Reset Crop').onClick(() => { this.cropBox = null; this.redraw(); }))
                .addButton(b => b.setButtonText('Insert').setCta().onClick(() => { this.handleInsert(); }))
				.addButton(b => b.setButtonText('Cancel').onClick(() => { this.callback(false, null); this.close(); }));
		} catch (err) {
			contentEl.createEl('p', { text: `Preview Error: ${err instanceof Error ? err.message : err}` });
			new Setting(contentEl).addButton(b => b.setButtonText('Close').onClick(() => { this.callback(false, null); this.close(); }));
		}
	}
    
    private setupCanvas() {
        if (!this.img || !this.ctx) return;
        this.canvas.width = this.img.width;
        this.canvas.height = this.img.height;
        
        this.canvas.addEventListener('mousedown', (e) => {
            this.isDragging = true;
            const pos = this.getMousePos(e);
            this.mStartX = pos.x; this.mStartY = pos.y;
            this.mCurrX = pos.x; this.mCurrY = pos.y;
            this.cropBox = null;
            this.redraw();
        });
        this.canvas.addEventListener('mousemove', (e) => {
            if (!this.isDragging) return;
            const pos = this.getMousePos(e);
            this.mCurrX = pos.x; this.mCurrY = pos.y;
            this.redraw();
        });
        window.addEventListener('mouseup', () => {
            if (this.isDragging) {
                this.isDragging = false;
                if (Math.abs(this.mCurrX - this.mStartX) > 10 && Math.abs(this.mCurrY - this.mStartY) > 10) {
                    this.cropBox = {
                        x: Math.min(this.mStartX, this.mCurrX),
                        y: Math.min(this.mStartY, this.mCurrY),
                        w: Math.abs(this.mCurrX - this.mStartX),
                        h: Math.abs(this.mCurrY - this.mStartY)
                    };
                } else { this.cropBox = null; }
                this.redraw();
            }
        });
        this.redraw();
    }
    
    private getMousePos(evt: MouseEvent) {
        const rect = this.canvas.getBoundingClientRect();
        const scaleX = this.canvas.width / rect.width;
        const scaleY = this.canvas.height / rect.height;
        return { x: (evt.clientX - rect.left) * scaleX, y: (evt.clientY - rect.top) * scaleY };
    }
    
    private redraw() {
        if (!this.ctx || !this.img) return;
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.ctx.drawImage(this.img, 0, 0);
        
        let cx = 0, cy = 0, cw = 0, ch = 0;
        let drawing = false;
        
        if (this.isDragging) {
            cx = Math.min(this.mStartX, this.mCurrX); cy = Math.min(this.mStartY, this.mCurrY);
            cw = Math.abs(this.mCurrX - this.mStartX); ch = Math.abs(this.mCurrY - this.mStartY);
            drawing = true;
        } else if (this.cropBox) {
            cx = this.cropBox.x; cy = this.cropBox.y; cw = this.cropBox.w; ch = this.cropBox.h;
            drawing = true;
        }
        
        if (drawing && cw > 0 && ch > 0) {
            this.ctx.fillStyle = 'rgba(0, 0, 0, 0.4)';
            this.ctx.fillRect(0, 0, this.canvas.width, cy);
            this.ctx.fillRect(0, cy, cx, ch);
            this.ctx.fillRect(cx + cw, cy, this.canvas.width - cx - cw, ch);
            this.ctx.fillRect(0, cy + ch, this.canvas.width, this.canvas.height - cy - ch);
            
            this.ctx.strokeStyle = '#00ff00';
            this.ctx.lineWidth = Math.max(2, this.canvas.width / 500); 
            this.ctx.strokeRect(cx, cy, cw, ch);
        }
    }
    
    private handleInsert() {
        if (this.cropBox && this.img) {
            const expCanvas = document.createElement('canvas');
            expCanvas.width = this.cropBox.w; expCanvas.height = this.cropBox.h;
            const expCtx = expCanvas.getContext('2d');
            if (expCtx) {
                expCtx.drawImage(this.img, this.cropBox.x, this.cropBox.y, this.cropBox.w, this.cropBox.h, 0, 0, this.cropBox.w, this.cropBox.h);
                expCanvas.toBlob(async (b) => {
                    if (b) {
                        const arr = await b.arrayBuffer();
                        this.callback(true, arr);
                    } else { this.callback(true, null); }
                    this.close();
                }, 'image/png');
                return;
            }
        }
        this.callback(true, null);
        this.close();
    }

	onClose() {
		if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
		this.contentEl.empty();
	}
}



// --- Settings Tab ---
class InkporterSettingsTab extends PluginSettingTab {
	plugin: Inkporter;
	constructor(app: App, plugin: Inkporter) { super(app, plugin); this.plugin = plugin; }

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl('h2', { text: 'Inkporter' });

		const p  = this.plugin;
		const s  = p.settings;
		const save = async () => { await p.saveSettings(); this.display(); };
		const method = s.localEngineMethod;  // 'local' | 'server'
		const model  = s.serverModel;        // 'auto' | 'v4' | 'v3'
		const isLocal  = method === 'local';
		const isServer = !isLocal;
		const isV3 = isServer && model === 'v3';

		// -- Extraction method (always visible) --------------------------------
		const methodSection = containerEl.createDiv();
		methodSection.style.cssText = 'padding:14px;background:var(--background-secondary);border-radius:8px;margin-bottom:16px;border:1px solid var(--background-modifier-border)';
		methodSection.createEl('h3', { text: 'Extraction method', attr: { style: 'margin-top:0' } });
		methodSection.createEl('p', {
			text: 'Local runs entirely inside Obsidian - nothing to install, works offline, slower on large images. ' +
			      'Python server needs a one-time setup but is faster and more configurable.',
			attr: { style: 'color:var(--text-muted);font-size:0.9em;margin:0 0 12px 0' }
		});

		new Setting(methodSection)
			.setName('Method')
			.setDesc(isLocal
				? 'Local: v4 int8 model runs inside Obsidian. Desktop only. ~250 ms load, ~570 ms per 512-px tile via WASM.' +
				  ' Slower on large pages than the Python server.' +
				  ' Requires downloading the model files once (see below).' +
				  ' Not available on mobile.' :
				'Python server: full-precision PyTorch model. Faster (GPU ~90 ms/image warm), more configurable.' +
				  ' Requires installing the Python engine once via the installer below.' +
				  ' Works on desktop only.' +
				  ' Choose the model in the dropdown below.')
			.addDropdown(d => {
				if (!Platform.isMobile) d.addOption('local', 'Local (no setup needed)');
				d.addOption('server', 'Python server (GPU/CPU, more control)');
				d.setValue(method);
				d.onChange(async (v) => { s.localEngineMethod = v; await save(); });
			});

		// Second dropdown: model, only when method=server
		if (isServer) {
			new Setting(methodSection)
				.setName('Model')
				.setDesc('Auto uses v4 if installed and benchmarked, otherwise v3.1. ' +
				         'v4 is recommended: better dot-grid/pencil handling, sensitivity slider active. ' +
				         'v3.1 gives access to paper-type and cleanup controls.')
				.addDropdown(d => {
					d.addOption('auto', 'Auto (recommended)');
					d.addOption('v4',   'v4 (best quality)');
					d.addOption('v3',   'v3.1 classic');
					d.setValue(model);
					d.onChange(async (v) => { s.serverModel = v; await save(); });
				});
		}

		// -- Local engine section ----------------------------------------------
		if (isLocal) {
			const localSection = containerEl.createDiv();
			localSection.style.cssText = 'padding:14px;background:var(--background-secondary);border-radius:8px;margin-bottom:16px;border:1px solid var(--background-modifier-border)';
			localSection.createEl('h3', { text: 'Local engine setup', attr: { style: 'margin-top:0' } });

			const { present, missing } = p.localAssetsStatus();
			const allOk = missing.length === 0;
			const statusEl = localSection.createEl('p');
			statusEl.style.color = allOk ? 'var(--color-green,#4caf50)' : 'var(--color-red,#f44336)';
			statusEl.setText(allOk
				? 'All ' + present.length + ' engine files present and ready.'
				: 'Missing files: ' + missing.join(', '));

			new Setting(localSection)
				.setName(allOk ? 'Re-download engine files' : 'Download local engine files')
				.setDesc(allOk
					? 'Force re-download even if files are already present.'
					: 'Files download automatically the first time you extract. Click below to download them now instead.')
				.addButton(b => b
					.setButtonText(allOk ? 'Re-download' : 'Download')
					.setCta()
					.onClick(async () => {
						const notice = new Notice('Downloading local engine files...', 0);
						try {
							await p.ensureLocalEngineAssets((msg) => notice.setMessage(msg));
							notice.hide();
							new Notice('Local engine ready!', 4000);
							this.display();
						} catch (e: any) {
							notice.hide();
							new Notice('Download failed: ' + (e?.message ?? e), 10000);
						}
					})
				);

			const sk = 'aiExtractionSensitivity' as const;
			let stc: TextComponent;
			new Setting(localSection)
				.setName('Ink sensitivity')
				.setDesc(
					'Controls the ink detection threshold. ' +
					'0 = bold ink only (threshold 0.65), 50 = default (threshold 0.50), 100 = keep faint pencil (threshold 0.35). ' +
					'Formula: threshold = 0.65 - sensitivity/100 x 0.30')
				.addText(t => {
					stc = t;
					t.setValue(s[sk].toString()).onChange(async (v) => {
						const n = parseInt(v, 10);
						if (!isNaN(n) && n >= 0 && n <= 100) { s[sk] = n; await p.saveSettings(); }
					});
				})
				.addSlider(sl => sl.setLimits(0, 100, 1).setValue(s[sk]).setDynamicTooltip().onChange(async (v) => {
					s[sk] = v; await p.saveSettings(); stc.setValue(v.toString());
				}));
		}

		// -- Python server sections --------------------------------------------
		if (isServer) {
			// --- Installer ---
			const setupSection = containerEl.createDiv();
			setupSection.style.cssText = 'padding:14px;background:var(--background-secondary);border-radius:8px;margin-bottom:16px;border:1px solid var(--background-modifier-border)';
			setupSection.createEl('h3', { text: 'Python engine installer', attr: { style: 'margin-top:0' } });
			setupSection.createEl('p', { text: 'Creates an isolated Python venv and installs PyTorch. Requires Python 3.10+ on your system PATH.' });
			new Setting(setupSection)
				.setName('Hardware accelerator')
				.setDesc('Choose CPU if you have no NVIDIA GPU. The CUDA payload is ~2.5 GB.')
				.addDropdown(d => {
					d.addOption('auto',   'Auto-detect');
					d.addOption('nvidia', 'NVIDIA GPU (CUDA)');
					d.addOption('mac',    'Apple Silicon');
					d.addOption('cpu',    'CPU only');
					d.setValue(s.targetHardware);
					d.onChange(async (v) => { s.targetHardware = v; await p.saveSettings(); });
				});
			const ibRow = setupSection.createDiv({ attr: { style: 'display:flex;gap:10px;margin-top:12px' } });
			ibRow.createEl('button', { text: 'Install Python engine', cls: 'mod-cta' }).onclick = () => p.installEngine();
			ibRow.createEl('button', { text: 'Support the developer' }).onclick = () => window.open('https://github.com/sponsors/AmadeussSystem', '_blank');

			// --- Server dashboard ---
			const dashSection = containerEl.createDiv();
			dashSection.style.cssText = 'padding:14px;background:var(--background-secondary);border-radius:8px;margin-bottom:16px;border:1px solid var(--background-modifier-border-hover);display:flex;flex-direction:column;gap:10px';
			const statusColor = p.serverStatus === 'RUNNING' ? '#4caf50' : p.serverStatus === 'STARTING' ? '#ffeb3b' : p.serverStatus === 'ERROR' ? '#f44336' : 'var(--text-muted)';
			const statusText  = p.serverStatus === 'RUNNING' ? 'Online' : p.serverStatus === 'STARTING' ? 'Starting...' : p.serverStatus === 'ERROR' ? 'Error - check console' : 'Stopped';
			const dh = dashSection.createDiv({ attr: { style: 'display:flex;justify-content:space-between;align-items:center' } });
			dh.createEl('h3', { text: 'Server status', attr: { style: 'margin:0' } });
			dh.createDiv({ attr: { style: 'padding:3px 10px;border-radius:12px;font-size:13px;font-weight:bold;background:rgba(0,0,0,0.4);color:' + statusColor + ';border:1px solid ' + statusColor } }).setText(statusText);
			const dc = dashSection.createDiv({ attr: { style: 'display:flex;gap:8px' } });
			const sb = dc.createEl('button', { text: 'Start', cls: 'mod-cta' });
			if (p.serverStatus !== 'STOPPED') sb.disabled = true;
			sb.onclick = () => p.startNeuralServer();
			const ob = dc.createEl('button', { text: 'Stop' });
			if (p.serverStatus === 'STOPPED') ob.disabled = true;
			ob.onclick = () => p.stopNeuralServer();
			const rb = dc.createEl('button', { text: 'Restart' });
			if (p.serverStatus === 'STOPPED') rb.disabled = true;
			rb.onclick = () => { p.stopNeuralServer(); setTimeout(() => p.startNeuralServer(), 1500); };

			// --- Server config ---
			new Setting(containerEl)
				.setName('Server URL')
				.setDesc('Host and port of the running Python server (e.g. http://localhost:8000).')
				.addText(t => t.setValue(s.apiServerUrl).onChange(async (v) => { s.apiServerUrl = v; await p.saveSettings(); }));
			new Setting(containerEl)
				.setName('Python server directory (override)')
				.setDesc('Leave blank to use the built-in engine folder. Set only to point at a custom install.')
				.addText(t => t.setPlaceholder('Leave empty for embedded').setValue(s.pythonServerDirectory).onChange(async (v) => { s.pythonServerDirectory = v; await p.saveSettings(); }));
			new Setting(containerEl)
				.setName('Auto-start engine on extraction')
				.setDesc('Boot the Python server automatically when you trigger an extraction.')
				.addToggle(t => t.setValue(s.autoStartOnExtract).onChange(async (v) => { s.autoStartOnExtract = v; await p.saveSettings(); }));
			new Setting(containerEl)
				.setName('Auto-start engine when Obsidian opens')
				.setDesc('Boot in the background at startup so the first extraction is instant. Uses ~200 MB RAM.')
				.addToggle(t => t.setValue(s.autoStartOnLoad).onChange(async (v) => { s.autoStartOnLoad = v; await p.saveSettings(); }));

			// --- Sensitivity (always shown for server) ---
			const sk2 = 'aiExtractionSensitivity' as const;
			let stc2: TextComponent;
			new Setting(containerEl)
				.setName('Ink sensitivity')
				.setDesc(isV3
					? 'How faint a stroke may be and still be kept. 0 = bold ink only, 100 = keep faint pencil.' :
					  'Maps to threshold: 50 = 0.50 (default), 0 = 0.65 (bold only), 100 = 0.35 (faint pencil).' +
					  ' Formula: threshold = 0.65 - sensitivity/100 x 0.30. Applies to Python v4 and local engine.')
				.addText(t => {
					stc2 = t;
					t.setValue(s[sk2].toString()).onChange(async (v) => {
						const n = parseInt(v, 10);
						if (!isNaN(n) && n >= 0 && n <= 100) { s[sk2] = n; await p.saveSettings(); }
					});
				})
				.addSlider(sl => sl.setLimits(0, 100, 1).setValue(s[sk2]).setDynamicTooltip().onChange(async (v) => {
					s[sk2] = v; await p.saveSettings(); stc2.setValue(v.toString());
				}));

			// --- v3-only controls ---
			if (isV3) {
				new Setting(containerEl)
					.setName('Noise cleanup strength')
					.setDesc('v3.1 only: aggressiveness of dot/speck/shadow removal. Not used by v4.')
					.addSlider(sl => sl.setLimits(0, 100, 1).setValue(s.cleanupStrength).setDynamicTooltip().onChange(async (v) => { s.cleanupStrength = v; await p.saveSettings(); }));
				new Setting(containerEl)
					.setName('Paper type')
					.setDesc('v3.1 only: auto-detect works for most pages. v4 handles paper types internally.')
					.addDropdown(d => {
						d.addOption('auto',    'Auto-detect');
						d.addOption('plain',   'Plain');
						d.addOption('dotgrid', 'Dot grid');
						d.addOption('lined',   'Lined');
						d.addOption('grid',    'Squared/math grid');
						d.setValue(s.paperType);
						d.onChange(async (v) => { s.paperType = v; await p.saveSettings(); });
					});
			} else {
				containerEl.createEl('p', {
					text: 'v4 uses a sensitivity-mapped threshold plus automatic speck removal. Cleanup strength and paper type are not applicable.',
					attr: { style: 'color:var(--text-muted);font-size:0.9em;margin:4px 0 12px 0' }
				});
			}
		}

		// -- Image output (always shown) ---------------------------------------
		containerEl.createEl('h3', { text: 'Image output' });
		new Setting(containerEl)
			.setName('Output directory')
			.setDesc('Vault-relative folder for processed images.')
			.addText(t => t.setPlaceholder(DEFAULT_SETTINGS.outputDirectory).setValue(s.outputDirectory).onChange(async (v) => { s.outputDirectory = v || DEFAULT_SETTINGS.outputDirectory; await p.saveSettings(); }));
		new Setting(containerEl)
			.setName('File name template')
			.setDesc('Placeholders: {timestamp}, {date}, {shortId}, {uuid}.')
			.addText(t => t.setPlaceholder(DEFAULT_SETTINGS.fileNameTemplate).setValue(s.fileNameTemplate).onChange(async (v) => { s.fileNameTemplate = v || DEFAULT_SETTINGS.fileNameTemplate; await p.saveSettings(); }));
		new Setting(containerEl)
			.setName('Max resolution (px)')
			.setDesc('Pre-scale before sending to server to reduce bandwidth. 0 = no limit.')
			.addText(t => t.setPlaceholder('0').setValue(s.maxWidth.toString()).onChange(async (v) => {
				const n = parseInt(v, 10);
				s.maxWidth = (!isNaN(n) && n >= 0) ? n : 0;
				s.maxHeight = s.maxWidth;
				await p.saveSettings();
			}));
	}
}
