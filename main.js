'use strict';

const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_WSS =
  'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const SEC_MS_GEC_VERSION = '1-143.0.3650.75';

const DEFAULT_SETTINGS = {
  engine: 'edge', // 'edge' = Edge 神经网络语音（自然）, 'system' = 系统语音
  triggerKey: 'l',
  defaultLang: 'fr-FR',
  rate: 1.0,
  volume: 1.0,
  showNotice: true,
  // 笔记 frontmatter「语言」属性值 → 发音 locale
  langMap: {
    '法语': 'fr-FR',
    '意大利语': 'it-IT',
    '日语': 'ja-JP',
    '英语': 'en-US',
    '德语': 'de-DE',
    '西班牙语': 'es-ES',
    '俄语': 'ru-RU',
    '俄罗斯语': 'ru-RU',
    '拉丁语': 'it-IT',
    '希腊语': 'el-GR',
    '世界语': 'fr-FR'
  },
  // locale → Edge 神经网络语音名称
  edgeVoices: {
    'fr-FR': 'fr-FR-DeniseNeural',
    'it-IT': 'it-IT-IsabellaNeural',
    'ja-JP': 'ja-JP-NanamiNeural',
    'en-US': 'en-US-AriaNeural',
    'de-DE': 'de-DE-KatjaNeural',
    'es-ES': 'es-ES-ElviraNeural',
    'ru-RU': 'ru-RU-SvetlanaNeural',
    'el-GR': 'el-GR-AthinaNeural',
    'zh-CN': 'zh-CN-XiaoxiaoNeural'
  }
};

class WordVoiceReaderPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.hoverEl = null;
    this.voices = [];
    this.audioEl = null;
    this.audioCache = new Map(); // "voice|text" -> blob URL

    this.loadVoices();
    if (window.speechSynthesis) {
      window.speechSynthesis.addEventListener(
        'voiceschanged',
        (this._onVoicesChanged = () => this.loadVoices())
      );
    }

    this.registerDomEvent(document, 'mouseover', (e) => {
      this.hoverEl = e.target;
    });

    this.registerDomEvent(document, 'keydown', (e) => {
      if (!this.settings.triggerKey) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() !== this.settings.triggerKey.toLowerCase()) return;
      if (this.isTyping(e.target)) return;
      const spoke = this.speakHovered();
      if (spoke) e.preventDefault();
    });

    this.addCommand({
      id: 'speak-hovered-word',
      name: '朗读鼠标悬停处的单词',
      callback: () => this.speakHovered()
    });

    this.addCommand({
      id: 'stop-speaking',
      name: '停止朗读',
      callback: () => this.stopAll()
    });

    this.addSettingTab(new WordVoiceSettingTab(this.app, this));
  }

  onunload() {
    this.stopAll();
    if (window.speechSynthesis && this._onVoicesChanged) {
      window.speechSynthesis.removeEventListener('voiceschanged', this._onVoicesChanged);
    }
    for (const url of this.audioCache.values()) URL.revokeObjectURL(url);
    this.audioCache.clear();
  }

  stopAll() {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (this.audioEl) {
      this.audioEl.pause();
      this.audioEl = null;
    }
  }

  loadVoices() {
    if (window.speechSynthesis) {
      this.voices = window.speechSynthesis.getVoices() || [];
    }
  }

  // 焦点在编辑器/输入框时不触发，避免打字时误读
  isTyping(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
    if (el.isContentEditable) return true;
    if (el.closest && el.closest('.cm-editor, .markdown-source-view')) return true;
    return false;
  }

  speakHovered() {
    const sel = window.getSelection();
    if (sel && sel.toString().trim()) {
      // 朗读选中文字时，也按所在笔记的「语言」属性选择发音
      const notePath = this.getNotePathFromElement(this.hoverEl) || this.app.workspace.getActiveFile()?.path;
      this.speak(sel.toString().trim(), notePath || null);
      return true;
    }
    const word = this.getWordFromElement(this.hoverEl);
    if (!word) {
      if (this.settings.showNotice) new Notice('没有找到可朗读的单词（把鼠标放在卡片上再按键）');
      return false;
    }
    this.speak(word.text, word.path);
    return true;
  }

  // 鼠标悬停在某个已打开的笔记视图内时，返回该笔记的路径
  getNotePathFromElement(el) {
    if (!el || !(el instanceof HTMLElement)) return null;
    if (!el.closest('.workspace-leaf')) return null;
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      if (leaf.view?.containerEl?.contains(el) && leaf.view.file) {
        return leaf.view.file.path;
      }
    }
    return null;
  }

  getWordFromElement(el) {
    if (!el || !(el instanceof HTMLElement)) return null;

    // 0) 悬停在打开的笔记内 → 直接朗读该笔记的文件名（单词）
    const notePath = this.getNotePathFromElement(el);
    if (notePath) {
      return { text: this.basename(notePath), path: notePath };
    }

    const dp = el.closest('[data-path]');
    if (dp) {
      const p = dp.getAttribute('data-path');
      return { text: this.basename(p), path: p };
    }

    const container = el.closest(
      '.bases-cards-item, .bases-tr, .bases-list-item, tr, .search-result-file-title'
    );
    const scope = container || el;

    const link = (el.closest && el.closest('a.internal-link')) || scope.querySelector('a.internal-link');
    if (link) {
      const href = link.getAttribute('data-href') || link.getAttribute('href') || link.textContent;
      return { text: this.basename(href), path: href };
    }

    const titleEl = scope.querySelector(
      '[data-property="file.name"], .bases-cards-line, .bases-file-name, .tree-item-inner'
    );
    if (titleEl && titleEl.textContent.trim()) {
      const t = titleEl.textContent.trim();
      return this.matchVaultFile(t) || { text: t, path: t };
    }

    const raw = (scope.innerText || '').trim();
    if (raw) {
      const firstLine = raw.split('\n').map((s) => s.trim()).filter(Boolean)[0];
      if (firstLine && firstLine.length <= 80) {
        return this.matchVaultFile(firstLine) || { text: firstLine, path: firstLine };
      }
    }
    return null;
  }

  // 提取的文字可能混入属性标签（如「名称accarezzare」），
  // 在全库文件名中找完全一致或作为其开头/结尾的最长匹配
  matchVaultFile(text) {
    if (!text) return null;
    let best = null;
    for (const f of this.app.vault.getMarkdownFiles()) {
      const b = f.basename;
      if (text === b) return { text: b, path: f.path };
      if (b.length >= 2 && (text.endsWith(b) || text.startsWith(b))) {
        if (!best || b.length > best.text.length) best = { text: b, path: f.path };
      }
    }
    return best;
  }

  basename(p) {
    if (!p) return '';
    const name = p.split('/').pop().split('\\').pop();
    return name.replace(/\.md$/i, '').trim();
  }

  // 通过笔记 frontmatter 的「语言」属性确定发音语言
  resolveLang(path) {
    if (!path) return this.settings.defaultLang;
    const name = this.basename(path);

    // 1) 按链接路径解析；2) 兜底：全库按文件名搜索
    let file = this.app.metadataCache.getFirstLinkpathDest(path.replace(/\.md$/i, ''), '');
    if (!file) {
      file = this.app.vault.getMarkdownFiles().find((f) => f.basename === name) || null;
    }

    if (file) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const langProp = fm && (fm['语言'] || fm['language'] || fm['lang']);
      if (langProp) {
        const key = Array.isArray(langProp) ? langProp[0] : String(langProp);
        const mapped = this.settings.langMap[String(key).trim()];
        console.log(`[单词语音] ${name} → 文件 ${file.path}，语言属性「${key}」→ ${mapped || '未映射，用默认'}`);
        if (mapped) return mapped;
      } else {
        console.log(`[单词语音] ${name} → 文件 ${file.path}，无「语言」属性，用默认 ${this.settings.defaultLang}`);
      }
    } else {
      console.log(`[单词语音] 未找到笔记「${name}」，用默认语言 ${this.settings.defaultLang}`);
    }
    return this.settings.defaultLang;
  }

  async speak(text, path) {
    const lang = this.resolveLang(path);
    if (this.settings.engine === 'edge') {
      const voice = this.settings.edgeVoices[lang];
      if (voice) {
        try {
          await this.speakEdge(text, voice);
          if (this.settings.showNotice) new Notice(`🔊 ${text}（${voice}）`, 2000);
          return;
        } catch (err) {
          console.error('Edge TTS 失败，回退到系统语音', err);
          if (this.settings.showNotice) new Notice('Edge 语音连接失败，使用系统语音');
        }
      }
    }
    this.speakSystem(text, lang);
  }

  // ---------- Edge 神经网络语音 ----------

  async speakEdge(text, voice) {
    const cacheKey = `${voice}|${this.settings.rate}|${text}`;
    let url = this.audioCache.get(cacheKey);
    if (!url) {
      const audioData = await this.fetchEdgeAudio(text, voice);
      url = URL.createObjectURL(new Blob([audioData], { type: 'audio/mpeg' }));
      this.audioCache.set(cacheKey, url);
      // 限制缓存条数
      if (this.audioCache.size > 300) {
        const firstKey = this.audioCache.keys().next().value;
        URL.revokeObjectURL(this.audioCache.get(firstKey));
        this.audioCache.delete(firstKey);
      }
    }
    this.stopAll();
    this.audioEl = new Audio(url);
    this.audioEl.volume = this.settings.volume;
    await this.audioEl.play();
  }

  // 该接口要求 Edge 浏览器的 User-Agent，浏览器 WebSocket 无法自定义，
  // 因此用 Node 的 https 手动完成 WebSocket 握手和帧收发（仅桌面端可用）
  fetchEdgeAudio(text, voice) {
    return new Promise((resolve, reject) => {
      let https, nodeCrypto;
      try {
        https = require('https');
        nodeCrypto = require('crypto');
      } catch (e) {
        reject(new Error('当前平台无 Node 环境（移动端不支持 Edge 语音）'));
        return;
      }

      const secMsGec = this.computeSecMsGec(nodeCrypto);
      const path =
        `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
        `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
        `&ConnectionId=${this.uuid()}`;

      const wsFrame = (payload) => {
        const data = Buffer.from(payload, 'utf8');
        const mask = nodeCrypto.randomBytes(4);
        let header;
        if (data.length < 126) {
          header = Buffer.alloc(2);
          header[1] = 0x80 | data.length;
        } else if (data.length < 65536) {
          header = Buffer.alloc(4);
          header[1] = 0x80 | 126;
          header.writeUInt16BE(data.length, 2);
        } else {
          header = Buffer.alloc(10);
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(data.length), 2);
        }
        header[0] = 0x81; // FIN + 文本帧
        const masked = Buffer.from(data);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
        return Buffer.concat([header, mask, masked]);
      };

      const req = https.request({
        host: 'speech.platform.bing.com',
        path,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': nodeCrypto.randomBytes(16).toString('base64'),
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          'Accept-Language': 'en-US,en;q=0.9',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
            'Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'
        }
      });

      const audio = [];
      let buf = Buffer.alloc(0);
      let done = false;
      const finish = (err, data) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        if (err) reject(err);
        else resolve(data);
      };
      const timeout = setTimeout(() => {
        req.destroy();
        finish(new Error('Edge TTS 超时'));
      }, 10000);

      req.on('upgrade', (res, socket) => {
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const opcode = buf[0] & 0x0f;
            let len = buf[1] & 0x7f;
            let off = 2;
            if (len === 126) {
              if (buf.length < 4) return;
              len = buf.readUInt16BE(2);
              off = 4;
            } else if (len === 127) {
              if (buf.length < 10) return;
              len = Number(buf.readBigUInt64BE(2));
              off = 10;
            }
            if (buf.length < off + len) return;
            const payload = buf.subarray(off, off + len);
            buf = buf.subarray(off + len);

            if (opcode === 0x1) {
              if (payload.toString('utf8').includes('Path:turn.end')) {
                socket.end();
                if (audio.length) finish(null, Buffer.concat(audio));
                else finish(new Error('未收到音频数据'));
                return;
              }
            } else if (opcode === 0x2) {
              // 二进制帧：前 2 字节是头部长度，头部含 Path:audio，其余是音频
              const headerLen = (payload[0] << 8) | payload[1];
              const h = payload.subarray(2, 2 + headerLen).toString('utf8');
              if (h.includes('Path:audio')) audio.push(payload.subarray(2 + headerLen));
            } else if (opcode === 0x9) {
              // ping → pong
              const mask = nodeCrypto.randomBytes(4);
              const p = Buffer.from(payload);
              for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
              socket.write(Buffer.concat([Buffer.from([0x8a, 0x80 | p.length]), mask, p]));
            } else if (opcode === 0x8) {
              socket.end();
              if (audio.length) finish(null, Buffer.concat(audio));
              else finish(new Error('连接被服务器关闭'));
              return;
            }
          }
        });
        socket.on('error', (e) => finish(e));

        socket.write(
          wsFrame(
            `X-Timestamp:${new Date().toString()}\r\n` +
              'Content-Type:application/json; charset=utf-8\r\n' +
              'Path:speech.config\r\n\r\n' +
              JSON.stringify({
                context: {
                  synthesis: {
                    audio: {
                      metadataoptions: {
                        sentenceBoundaryEnabled: 'false',
                        wordBoundaryEnabled: 'false'
                      },
                      outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
                    }
                  }
                }
              })
          )
        );
        const ratePct = Math.round((this.settings.rate - 1) * 100);
        const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';
        socket.write(
          wsFrame(
            `X-RequestId:${this.uuid()}\r\n` +
              'Content-Type:application/ssml+xml\r\n' +
              `X-Timestamp:${new Date().toString()}\r\n` +
              'Path:ssml\r\n\r\n' +
              `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
              `<voice name='${voice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>` +
              this.escapeXml(text) +
              `</prosody></voice></speak>`
          )
        );
      });

      req.on('response', (res) => finish(new Error(`握手被拒绝：HTTP ${res.statusCode}`)));
      req.on('error', (e) => finish(e));
      req.end();
    });
  }

  // Edge 接口的防滥用签名：5 分钟对齐的 Windows 时间戳 + token 的 SHA-256
  computeSecMsGec(nodeCrypto) {
    const WIN_EPOCH = 11644473600n;
    let ticks = BigInt(Math.floor(Date.now() / 1000)) + WIN_EPOCH;
    ticks -= ticks % 300n;
    ticks *= 10000000n;
    return nodeCrypto
      .createHash('sha256')
      .update(ticks.toString() + TRUSTED_CLIENT_TOKEN)
      .digest('hex')
      .toUpperCase();
  }

  escapeXml(s) {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/'/g, '&apos;')
      .replace(/"/g, '&quot;');
  }

  uuid() {
    return crypto.randomUUID().replace(/-/g, '');
  }

  // ---------- 系统语音（备用） ----------

  speakSystem(text, lang) {
    if (!window.speechSynthesis) {
      new Notice('当前环境不支持语音合成');
      return;
    }
    if (!this.voices.length) this.loadVoices();
    const prefix = lang.split('-')[0].toLowerCase();
    const voice =
      this.voices.find((v) => v.lang && v.lang.toLowerCase() === lang.toLowerCase()) ||
      this.voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) ||
      null;

    this.stopAll();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    if (voice) u.voice = voice;
    u.rate = this.settings.rate;
    u.volume = this.settings.volume;
    window.speechSynthesis.speak(u);

    if (this.settings.showNotice) {
      const voiceInfo = voice ? voice.name : `未找到 ${lang} 语音，使用系统默认`;
      new Notice(`🔊 ${text}（${lang}）\n${voiceInfo}`, 2500);
    }
  }

  async loadSettings() {
    const data = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    this.settings.langMap = Object.assign({}, DEFAULT_SETTINGS.langMap, data?.langMap);
    this.settings.edgeVoices = Object.assign({}, DEFAULT_SETTINGS.edgeVoices, data?.edgeVoices);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class WordVoiceSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('语音引擎')
      .setDesc('Edge 神经网络语音音质自然（需联网）；系统语音离线可用')
      .addDropdown((d) =>
        d
          .addOption('edge', 'Edge 神经网络语音（推荐）')
          .addOption('system', 'Windows 系统语音')
          .setValue(this.plugin.settings.engine)
          .onChange(async (v) => {
            this.plugin.settings.engine = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('触发按键')
      .setDesc('鼠标悬停在单词卡片上时按此键朗读（在编辑器中打字时不会触发）')
      .addText((t) =>
        t.setValue(this.plugin.settings.triggerKey).onChange(async (v) => {
          this.plugin.settings.triggerKey = v.trim().slice(-1).toLowerCase();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('默认发音语言')
      .setDesc('当笔记没有「语言」属性时使用，例如 fr-FR、it-IT、ja-JP')
      .addText((t) =>
        t.setValue(this.plugin.settings.defaultLang).onChange(async (v) => {
          this.plugin.settings.defaultLang = v.trim() || 'fr-FR';
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName('语速').addSlider((s) =>
      s
        .setLimits(0.5, 1.5, 0.1)
        .setValue(this.plugin.settings.rate)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.rate = v;
          await this.plugin.saveSettings();
        })
    );

    new Setting(containerEl).setName('音量').addSlider((s) =>
      s
        .setLimits(0.1, 1.0, 0.1)
        .setValue(this.plugin.settings.volume)
        .setDynamicTooltip()
        .onChange(async (v) => {
          this.plugin.settings.volume = v;
          await this.plugin.saveSettings();
        })
    );

    new Setting(containerEl)
      .setName('朗读时显示提示')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.showNotice).onChange(async (v) => {
          this.plugin.settings.showNotice = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('语言映射')
      .setDesc('每行一条：笔记「语言」属性值=发音locale，例如 法语=fr-FR')
      .addTextArea((t) => {
        t.inputEl.rows = 8;
        t.setValue(
          Object.entries(this.plugin.settings.langMap)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        ).onChange(async (v) => {
          this.plugin.settings.langMap = this.parseKV(v);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Edge 语音选择')
      .setDesc(
        '每行一条：locale=语音名。可选语音示例——法语: fr-FR-DeniseNeural(女)/fr-FR-HenriNeural(男)/fr-FR-RemyMultilingualNeural(男)/fr-FR-VivienneMultilingualNeural(女)；意大利语: it-IT-IsabellaNeural(女)/it-IT-ElsaNeural(女)/it-IT-DiegoNeural(男)/it-IT-GiuseppeMultilingualNeural(男)；日语: ja-JP-NanamiNeural(女)/ja-JP-KeitaNeural(男)'
      )
      .addTextArea((t) => {
        t.inputEl.rows = 10;
        t.inputEl.style.width = '100%';
        t.setValue(
          Object.entries(this.plugin.settings.edgeVoices)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        ).onChange(async (v) => {
          this.plugin.settings.edgeVoices = this.parseKV(v);
          await this.plugin.saveSettings();
        });
      });
  }

  parseKV(text) {
    const map = {};
    for (const line of text.split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return map;
  }
}

module.exports = WordVoiceReaderPlugin;
