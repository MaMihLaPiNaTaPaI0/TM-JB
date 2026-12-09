// ==UserScript==
// @name         steam一键取关鉴赏家+ 云存档检测，取关游戏，清空愿望单，极简全宽UI，支持时间/标签筛选
// @version      6.8.6
// @description  steam一键取关鉴赏家，取关游戏，清空愿望单。（极简全宽UI，支持时间/标签筛选 + 精准云存档检测）
// @match        *://store.steampowered.com/*
// @match        *://steamcommunity.com/*

// @updateURL    https://raw.githubusercontent.com/MaMihLaPiNaTaPaI0/TM-JB/main/scripts/STEAM/Steam-yijian-yichu.user.js
// @downloadURL  https://raw.githubusercontent.com/MaMihLaPiNaTaPaI0/TM-JB/main/scripts/STEAM/Steam-yijian-yichu.user.js

// @author       MaMihLaPiNaTaPaI0
// @namespace    https://github.com/MaMihLaPiNaTaPaI0/TM-JB
// @homepageURL  https://github.com/MaMihLaPiNaTaPaI0/TM-JB
// @supportURL   https://github.com/MaMihLaPiNaTaPaI0/TM-JB/issues
// @icon         https://github.com/MaMihLaPiNaTaPaI0.png
// @icon64       https://github.com/MaMihLaPiNaTaPaI0.png
// @license      MIT

// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_cookie
// @grant        unsafeWindow
// @run-at       document-end
// @connect      steamcommunity.com
// @connect      steampowered.com
// @connect      api.steampowered.com
// @connect      akamaihd.net
// @noframes

// ==/UserScript==

// ============================================================
// 原作者信息
// ============================================================
// 原脚本作者：HCLonely
//   原始地址：https://greasyfork.org/scripts/372255（steam一键移除 v0.7.8）
//   博客说明：https://blog.hclonely.com/posts/6a0923b1/
//
// 本版本基于原作者 v0.7.8 重写与维护（v0.8.x 系列），
// 由 MaMihLaPiNaTaPaI0 在原脚本基础上做了以下改动：
//   1. 修复"已登录却提示请先登录"——unsafeWindow + GM_cookie 读 HttpOnly
//   2. 修复"关注游戏列表总是空"——改用 dynamicstore 的 rgFollowedApps
//   3. 修复"愿望单只显示数字"——用 GetItems 批量补全
//   4. 新增手动输入 SteamID、API Key（用于标签），保存后持久化
//   5. UI 彻底重构：1200px宽大弹窗、极简双行头部、配置项折叠抽屉、底部状态栏
//   6. 深度整合云存档检测：改用原生 fetch 请求 API，精准识别 category_id 23
//   7. 将愿望单数据源选项直接展示在主界面筛选栏，方便切换
//   8. 取关 / 移除改为并发池 4 路 + 失败重试
//   9. 全站原生 DOM，不依赖 jQuery
//  10. 增加按时间范围（含至今）、按游戏标签的多维度筛选功能
// ============================================================

(function () {
    'use strict';

    const pageWindow = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    const VERSION = '6.8.6';

    // ============================================================
    // 1. 基础工具
    // ============================================================

    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[c]));
    }

    function parseJson(res) {
        if (res.response && typeof res.response === 'object') return res.response;
        try { return JSON.parse(res.responseText || ''); } catch { return null; }
    }

    // ============================================================
    // 2. 网络层
    // ============================================================

    function gmRequest(opts, retries = 1) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: opts.method || 'GET',
                url: opts.url,
                headers: opts.headers,
                data: opts.data,
                timeout: opts.timeout || 20000,
                responseType: opts.responseType || 'text',
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) return resolve(res);
                    if (retries > 0) {
                        setTimeout(() => gmRequest(opts, retries - 1).then(resolve, reject), 500);
                    } else {
                        reject(new Error(`HTTP ${res.status} for ${opts.url}`));
                    }
                },
                onerror: (e) => {
                    if (retries > 0) {
                        setTimeout(() => gmRequest(opts, retries - 1).then(resolve, reject), 500);
                    } else {
                        reject(e);
                    }
                },
                ontimeout: () => {
                    if (retries > 0) {
                        setTimeout(() => gmRequest(opts, retries - 1).then(resolve, reject), 500);
                    } else {
                        reject(new Error('timeout'));
                    }
                },
            });
        });
    }

    async function runLimited(items, limit, worker, onProgress) {
        const queue = items.slice();
        const total = items.length;
        let done = 0;
        const runNext = async () => {
            while (queue.length) {
                const item = queue.shift();
                try { await worker(item); }
                catch (e) { console.warn('[steam一键移除] worker error:', e); }
                done++;
                if (onProgress) onProgress(done, total);
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, runNext));
    }

    // ============================================================
    // 3. 身份与设置
    // ============================================================

    const identity = { steam64: '', persona: '', accountId: 0 };
    const MANUAL_ID_KEY = 'manual_steam64';
    const API_KEY = 'steam_api_key';
    let steam64Promise = null;

    function getManualSteam64() {
        const v = String(GM_getValue(MANUAL_ID_KEY, '') || '').trim();
        return /^\d{17}$/.test(v) ? v : '';
    }

    function getApiKey() {
        return String(GM_getValue(API_KEY, '') || '').trim();
    }

    function resolveIdentityFast() {
        const pw = pageWindow;
        try {
            if (pw && typeof pw.g_strWishlistBaseURL === 'string') {
                const m = pw.g_strWishlistBaseURL.match(/\/profiles\/(\d{17})/);
                if (m) identity.steam64 = m[1];
            }
        } catch (e) { /* ignore */ }
        try {
            const pd = pw && pw.g_rgProfileData;
            if (pd) {
                if (pd.steamid && /^\d{17}$/.test(String(pd.steamid))) {
                    identity.steam64 = identity.steam64 || String(pd.steamid);
                }
                if (pd.personaname) identity.persona = pd.personaname;
            }
        } catch (e) { /* ignore */ }
        try {
            if (pw && typeof pw.g_AccountID !== 'undefined') {
                identity.accountId = Number(pw.g_AccountID) || 0;
            }
        } catch (e) { /* ignore */ }
        
        const manual = getManualSteam64();
        if (manual) identity.steam64 = manual;
        return identity;
    }

    async function resolveVanityOrId(raw) {
        const s = String(raw || '').trim();
        if (!s) return '';
        if (/^\d{17}$/.test(s)) return s;
        let m = s.match(/\/profiles\/(\d{17})/);
        if (m) return m[1];
        let vanity = s;
        m = s.match(/\/(?:id|wishlist\/id)\/([^\/?#\s]+)/);
        if (m) vanity = decodeURIComponent(m[1]);
        try {
            const res = await gmRequest({
                url: `https://store.steampowered.com/wishlist/id/${encodeURIComponent(vanity)}?t=${Date.now()}`,
                timeout: 15000,
            }, 1);
            m = res.responseText.match(
                /g_strWishlistBaseURL\s*=\s*["'](?:https?:)?\/\/store\.steampowered\.com\/wishlist\/profiles\/(\d{17})/
            );
            if (m) return m[1];
        } catch (e) { /* ignore */ }
        try {
            const res = await gmRequest({
                url: `https://steamcommunity.com/id/${encodeURIComponent(vanity)}/?t=${Date.now()}`,
                timeout: 15000,
            }, 1);
            m = res.responseText.match(/\/profiles\/(\d{17})/);
            if (m) return m[1];
        } catch (e) { /* ignore */ }
        return '';
    }

    function getSteam64FromGMCookie() {
        if (typeof GM_cookie === 'undefined' || !GM_cookie || typeof GM_cookie.list !== 'function') {
            return Promise.resolve('');
        }
        return new Promise((resolve) => {
            try {
                GM_cookie.list({ name: 'steamLoginSecure' }, (cookies, error) => {
                    if (error || !Array.isArray(cookies)) return resolve('');
                    for (const c of cookies) {
                        if (c && typeof c.value === 'string') {
                            const m = c.value.match(/^(\d{17})/);
                            if (m) return resolve(m[1]);
                        }
                    }
                    resolve('');
                });
            } catch (e) { resolve(''); }
        });
    }

    function ensureSteam64() {
        if (identity.steam64) return Promise.resolve(identity.steam64);
        if (steam64Promise) return steam64Promise;

        steam64Promise = (async () => {
            resolveIdentityFast();
            if (identity.steam64) return identity.steam64;

            try {
                const fromGm = await getSteam64FromGMCookie();
                if (fromGm) { identity.steam64 = fromGm; return fromGm; }
            } catch (e) { /* ignore */ }

            try {
                const match = document.cookie.match(/(?:^|;\s*)steamLoginSecure=(\d{17})/);
                if (match) { identity.steam64 = match[1]; return match[1]; }
            } catch (e) { /* ignore */ }

            try {
                const res = await gmRequest({
                    url: `https://store.steampowered.com/dynamicstore/userdata/?t=${Date.now()}`,
                    responseType: 'json',
                    timeout: 20000,
                }, 1);
                const j = parseJson(res) || {};
                const sid = String(j.steamid || '');
                if (/^\d{17}$/.test(sid)) { identity.steam64 = sid; return sid; }
            } catch (e) { /* ignore */ }

            return '';
        })();
        return steam64Promise;
    }

    function getSessionId() {
        try { if (pageWindow.g_sessionID) return pageWindow.g_sessionID; }
        catch (e) { /* ignore */ }
        const cached = GM_getValue('session_id', '');
        if (cached) return cached;
        const m = document.cookie.match(/(?:^|;\s*)sessionid=([^;]+)/);
        return m ? decodeURIComponent(m[1]) : '';
    }

    // ============================================================
    // 4. UI 辅助与状态栏
    // ============================================================

    const ui = { settingEl: null, statusEl: null };

    function appendInfo(html) {
        if (!ui.statusEl) return;
        ui.statusEl.innerHTML = html;
        ui.statusEl.scrollLeft = ui.statusEl.scrollWidth;
    }

    function resetListUI() {
        if (ui.settingEl) ui.settingEl.innerHTML = '';
        if (ui.statusEl) ui.statusEl.innerHTML = '';
        const searchInput = $('#search_input');
        if (searchInput) searchInput.value = ''; 
        
        const filterTime = $('#filter_time');
        if (filterTime) filterTime.value = 'all';
        const popover = $('#custom_date_popover');
        if (popover) popover.classList.remove('active');
        
        const filterTag = $('#filter_tag');
        if (filterTag) {
            filterTag.innerHTML = '<option value="all">全部标签</option>';
            filterTag.value = 'all';
        }

        $$('.next').forEach((el) => el.classList.add('disabled'));
        const sa = $('#selectAll'); if (sa) sa.checked = false;
        const rev = $('#reverse'); if (rev) rev.checked = false;
    }

    function toast(message, isError) {
        const div = document.createElement('div');
        div.textContent = message;
        div.style.cssText = `
            position: fixed; top: 24px; left: 50%; transform: translateX(-50%) translateY(-8px);
            background: ${isError ? 'linear-gradient(135deg,#c94a4a,#a03333)' : 'linear-gradient(135deg,#3a8a5c,#2a6b45)'};
            color: #fff; padding: 12px 22px; border-radius: 6px;
            z-index: 10000000001; font-size: 13px; font-weight: 500;
            box-shadow: 0 6px 24px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.15);
            transition: opacity .3s, transform .3s; opacity: 0;
            max-width: 500px; text-align: center; line-height: 1.4;
            border: 1px solid ${isError ? 'rgba(255,120,120,.4)' : 'rgba(120,255,150,.3)'};
            font-family: "Motiva Sans", Arial, sans-serif;
        `;
        document.body.appendChild(div);
        requestAnimationFrame(() => {
            div.style.opacity = '1';
            div.style.transform = 'translateX(-50%) translateY(0)';
        });
        setTimeout(() => {
            div.style.opacity = '0';
            div.style.transform = 'translateX(-50%) translateY(-8px)';
        }, 3200);
        setTimeout(() => div.remove(), 3600);
    }

    // ============================================================
    // 5. 获取列表
    // ============================================================

    async function fetchUserData() {
        const steam64 = await ensureSteam64();
        if (!steam64) throw new Error('未能获取 steam64ID');
        const res = await gmRequest({
            url: `https://store.steampowered.com/dynamicstore/userdata/?id=${steam64}&t=${Date.now()}`,
            responseType: 'json',
            timeout: 30000,
        }, 1);
        return parseJson(res);
    }

    async function getCurators() {
        resetListUI();
        appendInfo('获取鉴赏家列表...');
        try {
            const data = await fetchUserData();
            const curatorsMap = (data && data.rgCurators) || {};
            const list = Object.values(curatorsMap)
                .filter((c) => c && c.clanid)
                .map((c) => ({ id: String(c.clanid), name: c.name || String(c.clanid) }));
            if (!list.length) {
                appendInfo(' <span class="rm-warn">鉴赏家列表为空</span>');
                return;
            }
            renderCheckboxList(list, 'curator');
            $('#unf_c')?.classList.remove('disabled');
            appendInfo(` <span class="rm-ok">获取成功</span> 共 ${list.length} 个鉴赏家`);
        } catch (e) {
            console.error(e);
            appendInfo(` <span class="rm-err">获取失败</span> ${escapeHtml(e.message)}`);
        }
    }

    async function getFollowGames() {
        resetListUI();
        appendInfo('获取已关注游戏列表...');
        try {
            const data = await fetchUserData();
            const followedAppids = ((data && data.rgFollowedApps) || []).map(String);

            if (!followedAppids.length) {
                appendInfo(' <span class="rm-warn">关注列表为空</span>');
                return;
            }

            renderCheckboxList(followedAppids.map((id) => ({ id, name: id })), 'app');
            $('#unf_g')?.classList.remove('disabled');
            appendInfo(` <span class="rm-ok">获取成功</span> 共 ${followedAppids.length} 个，加载详情中...`);

            fillGameData(followedAppids).then(() => {
                appendInfo(` <span class="rm-ok">全部加载完成</span> 共 ${followedAppids.length} 个`);
            });
        } catch (e) {
            console.error(e);
            appendInfo(` <span class="rm-err">获取失败</span> ${escapeHtml(e.message)}`);
        }
    }

    async function getWishlist() {
        resetListUI();
        appendInfo('获取愿望单列表...');
        try {
            const mode = $('#wishlist_source_mode')?.value || 'api';
            let list = [];
            let hasTime = false;

            if (mode === 'api') {
                appendInfo(' [API 获取] 正在拉取...');
                const steam64 = await ensureSteam64();
                if (!steam64) throw new Error('未能获取 steam64ID');

                const res = await gmRequest({
                    url: `https://api.steampowered.com/IWishlistService/GetWishlist/v1/?steamid=${steam64}&t=${Date.now()}`,
                    responseType: 'json',
                    timeout: 15000,
                }, 1);
                const j = parseJson(res) || {};
                const items = (j.response && j.response.items) || [];

                if (items.length > 0) {
                    hasTime = true;
                    items.sort((a, b) => (b.date_added || 0) - (a.date_added || 0));
                    list = items.map(it => ({
                        id: String(it.appid),
                        name: String(it.appid),
                        date_added: it.date_added
                    }));
                } else {
                    appendInfo('<span class="rm-warn">API 返回空(可能私密)，降级获取...</span>');
                    const data = await fetchUserData();
                    const appids = ((data && data.rgWishlist) || []).map(String);
                    list = appids.map(id => ({ id, name: id }));
                }
            } else {
                appendInfo(' [商店获取] 正在拉取...');
                const data = await fetchUserData();
                const appids = ((data && data.rgWishlist) || []).map(String);
                list = appids.map(id => ({ id, name: id }));
            }

            if (!list.length) {
                appendInfo(' <span class="rm-warn">愿望单为空</span>');
                return;
            }

            renderCheckboxList(list, 'app');
            $('#rem_g')?.classList.remove('disabled');
            appendInfo(` <span class="rm-ok">获取成功</span> 共 ${list.length} 个，加载详情中...`);

            const appids = list.map(it => it.id);
            fillGameData(appids).then(() => {
                appendInfo(` <span class="rm-ok">全部加载完成</span> 共 ${list.length} 个`);
            });
        } catch (e) {
            console.error(e);
            appendInfo(` <span class="rm-err">获取失败</span> ${escapeHtml(e.message)}`);
        }
    }

    const globalTags = new Set();
    let tagDictionary = null;

    async function getTagDictionary() {
        if (tagDictionary) return tagDictionary;
        const cache = GM_getValue('steam_tag_dict', null);
        if (cache) { tagDictionary = cache; return tagDictionary; }

        const apiKey = getApiKey();
        const url = `https://api.steampowered.com/IStoreService/GetTagList/v1/?language=schinese${apiKey ? `&key=${apiKey}` : ''}`;
        
        try {
            const res = await gmRequest({ url, responseType: 'json', timeout: 15000 }, 1);
            const j = parseJson(res) || {};
            if (j.response && j.response.tags) {
                tagDictionary = {};
                j.response.tags.forEach(t => { tagDictionary[t.tagid] = t.name; });
                GM_setValue('steam_tag_dict', tagDictionary);
                return tagDictionary;
            }
        } catch (e) {}
        return null;
    }

    async function fillGameData(appids) {
        const dict = await getTagDictionary();
        const BATCH_SIZE = 10; 
        const CONCURRENCY = 3;
        const BATCH_GAP_MS = 400;

        const batches = [];
        for (let i = 0; i < appids.length; i += BATCH_SIZE) {
            batches.push(appids.slice(i, i + BATCH_SIZE));
        }
        if (!batches.length) return true;

        let batchIndex = 0;
        let tagUpdated = false;

        const runBatch = async () => {
            while (batchIndex < batches.length) {
                const batch = batches[batchIndex++];
                const inputJson = JSON.stringify({
                    ids: batch.map((id) => ({ appid: Number(id) })),
                    context: { language: 'schinese', country_code: 'CN' },
                    data_request: { include_basic_info: true, include_tag_count: 20 },
                });

                try {
                    const res = await gmRequest({
                        url: `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(inputJson)}`,
                        responseType: 'json',
                        timeout: 20000,
                    }, 1);

                    const j = parseJson(res) || {};
                    const items = (j.response && j.response.store_items) || [];
                    
                    items.forEach((item) => {
                        if (!item || !item.appid) return;
                        const cb = $(`#setting input[value="${item.appid}"]`);
                        if (!cb) return;
                        const label = cb.closest('label');
                        
                        if (item.name) {
                            const a = label && label.querySelector('a');
                            if (a) a.textContent = item.name;
                            cb.name = item.name;
                        }
                        
                        if (dict && item.tags && Array.isArray(item.tags)) {
                            const tagsArr = item.tags.map(t => dict[t.tagid]).filter(Boolean);
                            if (tagsArr.length > 0) {
                                cb.dataset.tags = tagsArr.join(','); 
                                tagsArr.forEach(t => {
                                    if (!globalTags.has(t)) {
                                        globalTags.add(t);
                                        tagUpdated = true;
                                    }
                                });
                            }
                        }
                    });
                } catch (e) { }
                if (batchIndex < batches.length) await sleep(BATCH_GAP_MS);
            }
        };

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, runBatch));
        
        if (tagUpdated) {
            const filterTag = $('#filter_tag');
            if (filterTag) {
                const currentVal = filterTag.value;
                const sortedTags = Array.from(globalTags).sort();
                filterTag.innerHTML = '<option value="all">全部标签</option>' + 
                    sortedTags.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
                if (sortedTags.includes(currentVal) || currentVal === 'all') {
                    filterTag.value = currentVal;
                } else {
                    filterTag.value = 'all';
                }
            }
        }
        applyFilters();
        return true;
    }

    function renderCheckboxList(list, showLink) {
        const frag = document.createDocumentFragment();
        list.forEach((item) => {
            const p = document.createElement('p');
            p.className = 'checkbox';
            const label = document.createElement('label');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.name = item.name;
            cb.value = item.id;
            if (item.date_added) cb.dataset.date = item.date_added;

            cb.addEventListener('change', () => {
                const sa = $('#selectAll');
                if (sa) sa.checked = false;
            });
            label.appendChild(cb);
            
            if (showLink === 'curator') {
                const a = document.createElement('a');
                a.href = `https://store.steampowered.com/curator/${item.id}`;
                a.target = '_blank'; a.rel = 'noopener';
                a.textContent = item.name;
                label.appendChild(a);
            } else if (showLink === 'app') {
                const a = document.createElement('a');
                a.href = `https://steamcommunity.com/app/${item.id}`;
                a.target = '_blank'; a.rel = 'noopener';
                a.textContent = item.name;
                a.style.flex = '1'; 
                a.style.overflow = 'hidden';
                a.style.textOverflow = 'ellipsis';
                a.style.whiteSpace = 'nowrap';
                label.appendChild(a);

                if (item.date_added) {
                    const dateSpan = document.createElement('span');
                    dateSpan.style.cssText = 'font-size: 11px; color: #8f98a0; margin-left: auto; flex-shrink: 0; padding-left: 12px;';
                    const date = new Date(item.date_added * 1000);
                    const y = date.getFullYear();
                    const m = String(date.getMonth() + 1).padStart(2, '0');
                    const d = String(date.getDate()).padStart(2, '0');
                    dateSpan.textContent = `${y}-${m}-${d}`;
                    label.appendChild(dateSpan);
                }
            } else {
                label.appendChild(document.createTextNode(item.name));
            }
            p.appendChild(label);
            frag.appendChild(p);
        });
        ui.settingEl.innerHTML = '';
        ui.settingEl.appendChild(frag);
    }

    function applyFilters() {
        const kw = ($('#search_input')?.value || '').toLowerCase().trim();
        const timeMode = $('#filter_time')?.value || 'all';
        const tagFilter = $('#filter_tag')?.value || 'all';
        
        let startTime = 0, endTime = Infinity;
        const now = Date.now() / 1000; 
        
        if (timeMode !== 'all' && timeMode !== 'custom') {
            if (timeMode === '7') startTime = now - 7 * 24 * 3600;
            else if (timeMode === '30') startTime = now - 30 * 24 * 3600;
            else if (timeMode === 'future') startTime = now;
        } else if (timeMode === 'custom') {
            const startVal = $('#date_start')?.value;
            const endVal = $('#date_end')?.value;
            if (startVal) startTime = new Date(startVal).getTime() / 1000;
            if (endVal) endTime = new Date(endVal).getTime() / 1000 + 86399;
        }

        $$('#setting .checkbox').forEach(p => {
            const cb = p.querySelector('input[type="checkbox"]');
            if (!cb) return;
            let show = true;
            
            const name = (cb.name || '').toLowerCase();
            const id = (cb.value || '').toLowerCase();
            if (kw && !name.includes(kw) && !id.includes(kw)) show = false;
            
            if (show && (timeMode !== 'all')) {
                const dStr = cb.dataset.date;
                if (!dStr) show = false;
                else {
                    const d = parseInt(dStr, 10);
                    if (d < startTime || d > endTime) show = false;
                }
            }
            
            if (show && tagFilter !== 'all') {
                const tagsStr = cb.dataset.tags || '';
                if (!tagsStr.split(',').includes(tagFilter)) show = false;
            }

            p.style.display = show ? '' : 'none';
        });
    }

    // ============================================================
    // 6. 执行操作
    // ============================================================

    function collectChecked() {
        return $$('#setting input[type="checkbox"]:checked').map((cb) => ({
            id: cb.value, name: cb.name,
        }));
    }

    async function unfollowCurators(list) {
        const sid = getSessionId();
        let okCount = 0, failCount = 0;
        await runLimited(list, 4, async (c) => {
            try {
                const res = await gmRequest({
                    method: 'POST',
                    url: 'https://store.steampowered.com/curators/ajaxfollow',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                    data: `clanid=${encodeURIComponent(c.id)}&sessionid=${encodeURIComponent(sid)}&follow=0`,
                    responseType: 'json',
                }, 1);
                const j = parseJson(res) || {};
                const ok = (j.success && j.success.success === 1) || j.success === 1 || j.success === true;
                if (ok) { okCount++; appendInfo(`<span class="rm-ok">成功</span> 取关 ${escapeHtml(c.name)}`); }
                else { failCount++; appendInfo(`<span class="rm-err">失败</span> 取关 ${escapeHtml(c.name)}`); }
            } catch (e) {
                failCount++; appendInfo(`<span class="rm-err">失败</span> 取关 ${escapeHtml(c.name)}`);
            }
        }, (done, total) => {
            appendInfo(`进度: <span class="rm-prog">${done}</span> / ${total}`);
        });
        appendInfo(`<span class="rm-ok">完成</span> 成功 ${okCount} 个，失败 ${failCount} 个。<a href="https://store.steampowered.com/curators/mycurators/" target="_blank" rel="noopener">查看结果</a>`);
    }

    async function unfollowGames(list) {
        const sid = GM_getValue('session_id', '') || getSessionId();
        let okCount = 0, failCount = 0;
        await runLimited(list, 4, async (g) => {
            try {
                const res = await gmRequest({
                    method: 'POST',
                    url: `https://steamcommunity.com/app/${encodeURIComponent(g.id)}/stopfollowing`,
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                    data: `sessionid=${encodeURIComponent(sid)}`,
                }, 1);
                const text = (res.responseText || '').trim();
                if (text === 'null' || text === 'true') {
                    okCount++; appendInfo(`<span class="rm-ok">成功</span> 取关 ${escapeHtml(g.name)}`);
                } else {
                    failCount++; appendInfo(`<span class="rm-err">失败</span> 取关 ${escapeHtml(g.name)}`);
                }
            } catch (e) {
                failCount++; appendInfo(`<span class="rm-err">失败</span> 取关 ${escapeHtml(g.name)}`);
            }
        }, (done, total) => {
            appendInfo(`进度: <span class="rm-prog">${done}</span> / ${total}`);
        });
        const steam64 = await ensureSteam64();
        const link = steam64 ? `https://steamcommunity.com/profiles/${steam64}/followedgames/` : 'https://steamcommunity.com/my/followedgames/';
        appendInfo(`<span class="rm-ok">完成</span> 成功 ${okCount} 个，失败 ${failCount} 个。<a href="${link}" target="_blank" rel="noopener">查看结果</a>`);
    }

    async function removeWishlistBatch(appids) {
        const steam64 = await ensureSteam64();
        if (!steam64) { toast('未能获取 steam64ID，请在设置中手动填写', true); return; }
        const sid = getSessionId();
        let okCount = 0, failCount = 0;
        await runLimited(appids, 4, async (appid) => {
            try {
                const res = await gmRequest({
                    method: 'POST',
                    url: `https://store.steampowered.com/wishlist/profiles/${steam64}/remove/`,
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                    data: `appid=${encodeURIComponent(appid)}&sessionid=${encodeURIComponent(sid)}`,
                    responseType: 'json',
                }, 1);
                const j = parseJson(res) || {};
                if (j.success == 1 || j.success === true) {
                    okCount++; appendInfo(`<span class="rm-ok">成功</span> 移除 ID: ${appid}`);
                } else {
                    failCount++; appendInfo(`<span class="rm-err">失败</span> 移除 ID: ${appid}`);
                }
            } catch (e) {
                failCount++; appendInfo(`<span class="rm-err">失败</span> 移除 ID: ${appid}`);
            }
        }, (done, total) => {
            appendInfo(`进度: <span class="rm-prog">${done}</span> / ${total}`);
        });
        appendInfo(`<span class="rm-ok">完成</span> 成功 ${okCount} 个，失败 ${failCount} 个。<a href="https://store.steampowered.com/wishlist/profiles/${steam64}/" target="_blank" rel="noopener">查看结果</a>`);
    }

    // ============================================================
    // 7. App 页面「一键移除」与云存档检测
    // ============================================================

    function getAppIdFromUrl() {
        const m = location.href.match(/store\.steampowered\.com\/app\/(\d+)/);
        return m ? m[1] : '';
    }

    async function singleAppRemove(appid) {
        const steam64 = await ensureSteam64();
        if (!steam64) { toast('未能获取 steam64ID，请在设置中手动填写', true); return; }
        const sid = getSessionId();
        try {
            const res = await gmRequest({
                method: 'POST',
                url: `https://store.steampowered.com/wishlist/profiles/${steam64}/remove/`,
                headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                data: `appid=${encodeURIComponent(appid)}&sessionid=${encodeURIComponent(sid)}`,
                responseType: 'json',
            });
            const j = parseJson(res) || {};
            if (j.success == 1 || j.success === true) {
                const area = $('#add_to_wishlist_area');
                if (area) area.style.display = '';
                $$('a.queue_btn_active').forEach((el) => {
                    el.classList.remove('queue_btn_active');
                    el.innerHTML = '<span>已移除</span>';
                });
                const succ = $('#add_to_wishlist_area_success');
                if (succ) succ.style.display = 'none';
            }
        } catch (e) { }
        try {
            const res = await gmRequest({
                method: 'POST',
                url: 'https://store.steampowered.com/explore/followgame/',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                data: `sessionid=${encodeURIComponent(sid)}&appid=${encodeURIComponent(appid)}&unfollow=1`,
            });
            const text = (res.responseText || '').trim();
            if (text === 'true') {
                $$('.queue_btn_follow > .queue_btn_inactive').forEach((el) => { el.style.display = ''; });
                $$('.queue_btn_follow > .queue_btn_active').forEach((el) => { el.style.display = 'none'; });
            }
        } catch (e) { }
    }

    async function injectAppPageButton(retry = 10) {
        if (!/store\.steampowered\.com\/app\/\d+/.test(location.href)) return;
        if ($('.queue_btn_remove')) return;
        
        const target = $('div.queue_control_button.queue_btn_ignore');
        if (!target) {
            if (retry > 0) setTimeout(() => injectAppPageButton(retry - 1), 800);
            return;
        }
        
        // 一键移除按钮
        const wrapper = document.createElement('div');
        wrapper.className = 'queue_control_button queue_btn_remove';
        wrapper.innerHTML = `
            <div class="btnv6_blue_hoverfade btn_medium queue_btn_inactive rm-quick-btn" data-tooltip-text="移除愿望单和取消关注。">
                <span>⚡ 一键移除</span>
            </div>`;
        target.insertAdjacentElement('afterend', wrapper);
        wrapper.querySelector('.queue_btn_inactive').addEventListener('click', async () => {
            const appid = getAppIdFromUrl();
            if (!appid) return;
            await singleAppRemove(appid);
        });

        const appid = getAppIdFromUrl();
        if (!appid) return;

        let hasCloud = false;
        try {
            // 使用原生 fetch 请求，带上 t 防缓存，完全模拟网页真实请求
            const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=categories&l=schinese&t=${Date.now()}`);
            const j = await res.json();
            const data = j[appid];
            
            if (data && data.success && data.data && data.data.categories) {
                hasCloud = data.data.categories.some(c => c.id === 23);
            }
        } catch (e) {
            console.warn('[steam一键移除] 云存档检测请求失败:', e);
        }

        // 渲染 UI
        const cloudUrl = `https://store.steampowered.com/account/remotestorageapp/?appid=${appid}&index=0`;
        
        // 1. 在“一键移除”旁边注入云存档按钮
        const cloudWrapper = document.createElement('div');
        cloudWrapper.className = 'queue_control_button queue_btn_cloud';
        cloudWrapper.style.marginLeft = '5px';
        cloudWrapper.innerHTML = `
            <a class="btnv6_blue_hoverfade btn_medium ${hasCloud ? 'rm-cloud-active' : 'rm-cloud-disabled'}" href="${hasCloud ? cloudUrl : 'javascript:void(0)'}" ${hasCloud ? 'target="_blank"' : ''} data-tooltip-text="${hasCloud ? '查看当前游戏的云端存档文件' : '该游戏不支持云存档'}">
                <span>☁️ ${hasCloud ? '有云存档' : '无云存档'}</span>
            </a>`;
        wrapper.insertAdjacentElement('afterend', cloudWrapper);

        // 2. 在导航栏“一键移除”后追加图标
        if (hasCloud) {
            const navBtn = $('#remove_btn');
            if (navBtn) navBtn.innerHTML = '一键移除 <span style="font-size:12px;color:#66c0f4;">[☁️]</span>';
        }

        // 3. 更新弹窗内的云存档按钮状态
        const modalCloudBtn = $('#cloudsave_btn');
        if (modalCloudBtn) {
            if (hasCloud) {
                modalCloudBtn.classList.add('rm-btn-active');
                modalCloudBtn.textContent = '☁️ 当前游戏有云存档';
                modalCloudBtn.href = cloudUrl;
            } else {
                modalCloudBtn.classList.remove('rm-btn-active');
                modalCloudBtn.textContent = '☁️ 当前游戏无云存档';
                modalCloudBtn.style.opacity = '0.6';
                modalCloudBtn.href = 'javascript:void(0)';
            }
        }
    }

    // ============================================================
    // 8. 弹窗显示/隐藏
    // ============================================================

    function showModal() {
        const modal = $('#remove');
        if (modal) modal.classList.add('visible');
    }
    function hideModal() {
        const modal = $('#remove');
        if (modal) modal.classList.remove('visible');
    }

    // ============================================================
    // 9. UI 注入
    // ============================================================

    function buildModal() {
        const div = document.createElement('div');
        div.id = 'remove';
        div.innerHTML = `
            <div class="rm-header">
                <div class="rm-title">
                    <span class="rm-icon">⚡</span>
                    <span>Steam 一键移除</span>
                    <span class="rm-desc">全宽列表 | 时间/标签筛选 | 极速响应</span>
                </div>
                <div class="rm-header-actions">
                    <a id="remove_close" class="rm-close" title="关闭">×</a>
                </div>
            </div>
            
            <div class="rm-toolbar">
                <div class="rm-toolbar-group" style="position:relative;">
                    <a id="toggle_settings" class="rm-btn rm-btn-blue">⚙️ 配置</a>
                    <!-- 配置弹出面板 -->
                    <div id="rm_settings_popover" class="rm-popover">
                        <div class="rm-popover-row">
                            <span class="rm-label">SteamID</span>
                            <input id="manual_steam_id" type="text" placeholder="自动获取" class="rm-input" style="flex:1;">
                            <a id="manual_id_clear" class="rm-btn rm-btn-mini">清空</a>
                        </div>
                        <div class="rm-popover-row">
                            <span class="rm-label">API Key</span>
                            <input id="api_key_input" type="text" placeholder="用于加载标签 (可选)" class="rm-input" style="flex:1;">
                        </div>
                    </div>
                </div>
                <div class="rm-toolbar-sep"></div>
                <div class="rm-toolbar-group">
                    <a id="get_fcl" class="rm-btn rm-btn-blue">获取鉴赏家</a>
                    <a id="get_fgl" class="rm-btn rm-btn-blue">获取关注游戏</a>
                    <a id="get_wl"  class="rm-btn rm-btn-blue">获取愿望单</a>
                </div>
                <div class="rm-toolbar-sep"></div>
                <div class="rm-toolbar-group">
                    <a id="unf_c" class="rm-btn rm-btn-red next disabled">取关鉴赏家</a>
                    <a id="unf_g" class="rm-btn rm-btn-red next disabled">取关游戏</a>
                    <a id="rem_g" class="rm-btn rm-btn-red next disabled">移除愿望单</a>
                </div>
                <div class="rm-toolbar-sep"></div>
                <div class="rm-toolbar-group">
                    <a id="cloudsave_btn" class="rm-btn rm-btn-blue" target="_blank">☁️ 通用云存档管理</a>
                </div>
            </div>

            <div class="rm-filters">
                <input id="search_input" type="text" placeholder="🔍 搜索游戏名 / AppID..." class="rm-input" style="flex:1;">
                <select id="filter_time" class="rm-select">
                    <option value="all">全部时间</option>
                    <option value="7">最近 7 天</option>
                    <option value="30">最近 30 天</option>
                    <option value="future">至今 (未来/未发售)</option>
                    <option value="custom">自定义...</option>
                </select>
                <select id="filter_tag" class="rm-select">
                    <option value="all">全部标签</option>
                </select>
                
                <!-- 愿望单源直接展示在主界面 -->
                <select id="wishlist_source_mode" class="rm-select" title="愿望单数据来源">
                    <option value="api">API (带时间)</option>
                    <option value="store">商店 (纯ID)</option>
                </select>
                
                <div id="custom_date_popover">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                        <span style="font-size:11px;color:#8f98a0;">自定义时间</span>
                        <a href="javascript:void(0)" id="close_date_popover" style="color:#c94a4a;text-decoration:none;font-size:14px;">×</a>
                    </div>
                    <input type="date" id="date_start" class="rm-input" style="width:100%; margin-bottom:6px;">
                    <input type="date" id="date_end" class="rm-input" style="width:100%; margin-bottom:8px;">
                    <button id="apply_date_btn" class="rm-btn rm-btn-blue" style="width:100%;">确定筛选</button>
                </div>
            </div>

            <div id="setting"></div>

            <div class="rm-footer">
                <label><input id="selectAll" type="checkbox"> 全选</label>
                <label><input id="reverse" type="checkbox"> 反选</label>
                <div id="status_bar" class="rm-status-bar"></div>
            </div>
        `;
        document.body.appendChild(div);
        return div;
    }

    function isLoggedInQuick() {
        resolveIdentityFast();
        if (identity.accountId || identity.steam64) return true;
        if (/(?:^|;\s*)steamLoginSecure=[^;]+/.test(document.cookie)) return true;
        return false;
    }

    async function verifyLoggedIn() {
        try {
            const res = await gmRequest({
                url: 'https://store.steampowered.com/pointssummary/ajaxgetasyncconfig',
                responseType: 'json',
                timeout: 8000,
            }, 0);
            const j = parseJson(res) || {};
            return !!(j && j.data && j.data.logged_in);
        } catch (e) { return false; }
    }

    async function onMenuClick() {
        if (location.host === 'steamcommunity.com') {
            if (confirm('此功能需要在商店页面运行，是否跳转？')) {
                location.href = 'https://store.steampowered.com/';
            }
            return;
        }
        ensureSteam64();
        showModal();
        if (!isLoggedInQuick() && !getManualSteam64()) {
            verifyLoggedIn().then((ok) => {
                if (!ok && !getManualSteam64()) {
                    toast('检测到可能未登录，请在设置⚙️中手动填写 SteamID', true);
                }
            });
        }
    }

    function injectMenuButton() {
        const nav = $('.supernav_container');
        if (!nav) return false;
        const a = document.createElement('a');
        a.id = 'remove_btn';
        a.className = 'menuitem supernav';
        a.href = 'javascript:void(0)';
        a.textContent = '一键移除';
        nav.appendChild(a);
        a.addEventListener('click', onMenuClick);
        return true;
    }

    function bindModalEvents() {
        ui.settingEl = $('#setting');
        ui.statusEl = $('#status_bar');

        $('#remove_close')?.addEventListener('click', hideModal);
        
        // 云存档按钮默认逻辑（如果是非 App 页）
        const cloudsaveBtn = $('#cloudsave_btn');
        if (cloudsaveBtn && !/store\.steampowered\.com\/app\/\d+/.test(location.href)) {
            cloudsaveBtn.href = 'https://store.steampowered.com/account/remotestorage';
        }

        // 配置项弹窗开关
        $('#toggle_settings')?.addEventListener('click', (e) => {
            e.stopPropagation();
            $('#rm_settings_popover').classList.toggle('active');
        });
        document.addEventListener('click', (e) => {
            const popover = $('#rm_settings_popover');
            const btn = $('#toggle_settings');
            if (popover && popover.classList.contains('active') && !popover.contains(e.target) && e.target !== btn) {
                popover.classList.remove('active');
            }
        });

        $('#get_fcl')?.addEventListener('click', getCurators);
        $('#get_fgl')?.addEventListener('click', getFollowGames);
        $('#get_wl')?.addEventListener('click', getWishlist);

        $('#unf_c')?.addEventListener('click', async () => {
            const btn = $('#unf_c');
            if (btn.classList.contains('disabled')) return;
            const list = collectChecked();
            if (!list.length) { toast('未选中鉴赏家！', true); return; }
            btn.classList.add('disabled');
            try { await unfollowCurators(list); } finally { btn.classList.remove('disabled'); }
        });

        $('#unf_g')?.addEventListener('click', async () => {
            const btn = $('#unf_g');
            if (btn.classList.contains('disabled')) return;
            const list = collectChecked();
            if (!list.length) { toast('未选中游戏！', true); return; }
            btn.classList.add('disabled');
            try { await unfollowGames(list); } finally { btn.classList.remove('disabled'); }
        });

        $('#rem_g')?.addEventListener('click', async () => {
            const btn = $('#rem_g');
            if (btn.classList.contains('disabled')) return;
            const list = collectChecked().map(x => x.id);
            if (!list.length) { toast('未选中游戏！', true); return; }
            btn.classList.add('disabled');
            try { await removeWishlistBatch(list); } finally { btn.classList.remove('disabled'); }
        });

        $('#search_input')?.addEventListener('input', applyFilters);
        
        $('#filter_time')?.addEventListener('change', function() {
            const popover = $('#custom_date_popover');
            if (this.value === 'custom') popover.classList.add('active');
            else popover.classList.remove('active');
            applyFilters();
        });

        $('#close_date_popover')?.addEventListener('click', () => {
            $('#custom_date_popover').classList.remove('active');
            $('#filter_time').value = 'all';
            applyFilters();
        });
        
        $('#apply_date_btn')?.addEventListener('click', () => {
            $('#custom_date_popover').classList.remove('active');
            applyFilters();
        });

        $('#filter_tag')?.addEventListener('change', applyFilters);

        $('#selectAll')?.addEventListener('change', function () {
            const checked = this.checked;
            $$('#setting .checkbox').forEach((p) => {
                if (p.style.display !== 'none') {
                    const cb = p.querySelector('input[type="checkbox"]');
                    if (cb) cb.checked = checked;
                }
            });
        });

        $('#reverse')?.addEventListener('change', function () {
            $$('#setting .checkbox').forEach((p) => {
                if (p.style.display !== 'none') {
                    const cb = p.querySelector('input[type="checkbox"]');
                    if (cb) cb.checked = !cb.checked;
                }
            });
            const sa = $('#selectAll'); if (sa) sa.checked = false;
            this.checked = false;
        });

        // 配置项修改
        const manualInput = $('#manual_steam_id');
        const apiKeyInput = $('#api_key_input');
        
        if (manualInput) {
            const saved = GM_getValue(MANUAL_ID_KEY, '') || '';
            if (saved) manualInput.value = saved;
            manualInput.addEventListener('change', async () => {
                const val = manualInput.value.trim();
                if (!val) {
                    GM_setValue(MANUAL_ID_KEY, '');
                    identity.steam64 = '';
                    steam64Promise = null;
                    return;
                }
                const id = await resolveVanityOrId(val);
                if (id) {
                    GM_setValue(MANUAL_ID_KEY, id);
                    identity.steam64 = id;
                    steam64Promise = null;
                    manualInput.value = id;
                } else {
                    toast('SteamID 解析失败', true);
                }
            });
        }
        
        if (apiKeyInput) {
            const saved = GM_getValue(API_KEY, '') || '';
            if (saved) apiKeyInput.value = saved;
            apiKeyInput.addEventListener('change', () => {
                const val = apiKeyInput.value.trim();
                GM_setValue(API_KEY, val);
                tagDictionary = null;
                GM_setValue('steam_tag_dict', null);
                toast(val ? 'API Key 已保存，将用于加载标签' : 'API Key 已清空', false);
            });
        }

        $('#manual_id_clear')?.addEventListener('click', () => {
            GM_setValue(MANUAL_ID_KEY, '');
            identity.steam64 = '';
            steam64Promise = null;
            if (manualInput) manualInput.value = '';
        });
    }

    // ============================================================
    // 10. 样式
    // ============================================================

    function injectStyles() {
        GM_addStyle(`
            #remove_btn {
                position: relative; color: #66c0f4 !important; font-weight: 500; cursor: pointer;
            }
            #remove_btn::after {
                content: ''; position: absolute; left: 7px; right: 7px; bottom: 0; height: 2px;
                background: linear-gradient(90deg, #66c0f4, #4a90d9); border-radius: 1px 1px 0 0;
                opacity: .55; transition: opacity .15s ease; pointer-events: none;
            }
            #remove_btn:hover { color: #ffffff !important; }
            #remove_btn:hover::after { opacity: 1; }

            .rm-quick-btn {
                background: linear-gradient(135deg, #4a90d9 0%, #66c0f4 100%) !important;
                color: #fff !important; border-radius: 3px;
                box-shadow: 0 2px 6px rgba(102,192,244,.35), inset 0 1px 0 rgba(255,255,255,.3);
                transition: all .2s;
            }
            .rm-quick-btn:hover {
                background: linear-gradient(135deg, #5ba0e9 0%, #7fd0ff 100%) !important;
                box-shadow: 0 3px 10px rgba(102,192,244,.55), inset 0 1px 0 rgba(255,255,255,.4);
            }

            /* 云存档按钮在主页面的状态 */
            .rm-cloud-active { background: linear-gradient(180deg, #5ba0e9 0%, #4a90d9 100%) !important; color: #fff !important; border-color: #66c0f4 !important; }
            .rm-cloud-active:hover { background: linear-gradient(180deg, #7fd0ff 0%, #5ba0e9 100%) !important; }
            .rm-cloud-disabled { background: #2a475e !important; color: #666 !important; border-color: #1b2838 !important; cursor: not-allowed; }

            #remove {
                background: linear-gradient(180deg, #1b2838 0%, #16202d 100%);
                position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%) scale(.96);
                border-radius: 10px; width: 1200px; height: 88vh; max-width: 95vw; max-height: 95vh;
                z-index: 99999999999; opacity: 0; pointer-events: none;
                transition: opacity .22s ease, transform .22s cubic-bezier(.34, 1.3, .64, 1);
                box-shadow: 0 20px 60px rgba(0,0,0,.85), 0 0 0 1px rgba(102,192,244,.25), inset 0 1px 0 rgba(255,255,255,.05);
                display: flex; flex-direction: column; overflow: hidden;
                color: #c6d4df; font-family: "Motiva Sans", Arial, sans-serif; font-size: 13px;
            }
            #remove.visible { opacity: 1; pointer-events: auto; transform: translate(-50%, -50%) scale(1); }

            .rm-header {
                display: flex; align-items: center; justify-content: space-between;
                padding: 10px 16px; background: linear-gradient(90deg, #2a475e 0%, #1e3a4c 100%);
                border-bottom: 1px solid rgba(102,192,244,.2); flex-shrink: 0;
            }
            .rm-title {
                font-size: 16px; font-weight: 600; color: #fff;
                display: flex; align-items: center; gap: 8px; text-shadow: 0 1px 3px rgba(0,0,0,.5);
            }
            .rm-icon { font-size: 20px; filter: drop-shadow(0 0 6px rgba(102,192,244,.6)); }
            .rm-desc {
                font-size: 11px; color: #66c0f4; background: rgba(102,192,244,.15);
                padding: 2px 8px; border-radius: 10px; margin-left: 6px; font-weight: 500; border: 1px solid rgba(102,192,244,.25);
            }
            .rm-header-actions { display: flex; align-items: center; gap: 10px; }
            .rm-close {
                font-size: 24px; color: #8f98a0; text-decoration: none; line-height: 1;
                width: 28px; height: 28px; display: flex; align-items: center; justify-content: center;
                border-radius: 50%; transition: all .2s; cursor: pointer; user-select: none;
            }
            .rm-close:hover { background: #c94a4a; color: #fff; transform: rotate(90deg); box-shadow: 0 0 12px rgba(201,74,74,.5); }

            /* 工具栏 */
            .rm-toolbar {
                display: flex; align-items: center; padding: 12px 16px; gap: 10px;
                flex-shrink: 0; background: rgba(0,0,0,0.05); flex-wrap: wrap;
            }
            .rm-toolbar-group { display: flex; gap: 8px; }
            .rm-toolbar-sep { width: 1px; height: 24px; background: #2a475e; margin: 0 6px; }

            /* 筛选栏 */
            .rm-filters {
                display: flex; align-items: center; padding: 0 16px 10px 16px;
                gap: 8px; flex-shrink: 0; position: relative;
            }

            /* 按钮 */
            .rm-btn {
                display: inline-flex; align-items: center; justify-content: center;
                height: 30px; padding: 0 16px; border-radius: 4px; font-size: 13px; font-weight: 600;
                cursor: pointer; text-decoration: none; transition: all .2s; user-select: none; box-sizing: border-box;
            }
            .rm-btn-blue { background: linear-gradient(180deg, #2a475e 0%, #1e3a4c 100%); color: #8fbcdf; border: 1px solid #3a6a8a; }
            .rm-btn-blue:hover { background: linear-gradient(180deg, #3a6a8a 0%, #2a475e 100%); color: #fff; border-color: #66c0f4; }
            
            .rm-btn.rm-btn-active { background: linear-gradient(180deg, #5ba0e9 0%, #4a90d9 100%); color: #fff; border-color: #66c0f4; }
            .rm-btn.rm-btn-active:hover { background: linear-gradient(180deg, #7fd0ff 0%, #5ba0e9 100%); }

            .rm-btn-red { background: linear-gradient(180deg, #d9534f 0%, #b03a36 100%); color: #fff; border: 1px solid #e05550; }
            .rm-btn-red:hover { background: linear-gradient(180deg, #e6635e 0%, #c04540 100%); box-shadow: 0 0 10px rgba(217,83,79,.5); }
            .rm-btn.disabled { background: linear-gradient(180deg, #2a2a2a 0%, #1e1e1e 100%) !important; color: #555 !important; border-color: #3a3a3a !important; cursor: not-allowed !important; pointer-events: none; box-shadow: none !important; }
            .rm-btn-mini { height: 26px; padding: 0 8px; font-size: 11px; background: #2a475e; color: #66c0f4; border: 1px solid #3a6a8a; }
            .rm-btn-mini:hover { background: #3a6a8a; color: #fff; }

            /* 输入框与下拉 */
            .rm-input {
                height: 30px; background: #0e1419; border: 1px solid #2a475e; color: #c6d4df;
                border-radius: 3px; padding: 0 10px; font-size: 12px; outline: none; transition: all .2s; box-sizing: border-box;
            }
            .rm-input:focus { border-color: #66c0f4; box-shadow: 0 0 0 2px rgba(102,192,244,.2); }
            .rm-select {
                height: 30px; background: #0e1419; border: 1px solid #2a475e; color: #66c0f4;
                border-radius: 3px; padding: 0 6px; font-size: 12px; outline: none; cursor: pointer; transition: all .2s; box-sizing: border-box;
            }
            .rm-select:focus { border-color: #66c0f4; }
            .rm-label { font-size: 11px; color: #8f98a0; text-transform: uppercase; font-weight: 600; white-space: nowrap; }

            /* 配置弹窗 */
            .rm-popover {
                position: absolute; top: 36px; left: 0; width: 320px;
                background: #1b2838; border: 1px solid #66c0f4; border-radius: 4px; padding: 12px;
                z-index: 100; box-shadow: 0 8px 24px rgba(0,0,0,0.8); display: none; flex-direction: column; gap: 10px;
            }
            .rm-popover.active { display: flex; }
            .rm-popover-row { display: flex; align-items: center; gap: 8px; }

            /* 悬浮的自定义日期面板 */
            #custom_date_popover {
                position: absolute; top: 36px; right: 16px; width: 220px;
                background: #1b2838; border: 1px solid #66c0f4; border-radius: 4px; padding: 10px;
                z-index: 100; box-shadow: 0 8px 24px rgba(0,0,0,0.8); display: none; flex-direction: column;
            }
            #custom_date_popover.active { display: flex; }

            /* 列表区域 */
            #setting {
                flex: 1; background: #0e1419; border: 1px solid rgba(102,192,244,.1);
                border-radius: 4px; margin: 0 16px; padding: 8px; overflow-y: auto;
                box-sizing: border-box; box-shadow: inset 0 2px 8px rgba(0,0,0,.3);
            }
            #setting::-webkit-scrollbar { width: 8px; }
            #setting::-webkit-scrollbar-track { background: rgba(0,0,0,.3); border-radius: 4px; }
            #setting::-webkit-scrollbar-thumb { background: #2a475e; border-radius: 4px; }
            #setting::-webkit-scrollbar-thumb:hover { background: #3a6a8a; }

            #setting .checkbox {
                padding: 4px 8px; border-radius: 3px; transition: background .15s; margin: 1px 0;
                display: flex; align-items: center; font-size: 13px;
            }
            #setting .checkbox:hover { background: rgba(102,192,244,.08); }
            #setting .checkbox label { cursor: pointer; display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; }
            #setting .checkbox input[type="checkbox"] { accent-color: #66c0f4; cursor: pointer; flex-shrink: 0; width: 14px; height: 14px; }
            #setting .checkbox a { color: #8fbcdf; text-decoration: none; transition: color .15s; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            #setting .checkbox a:hover { color: #66c0f4; text-decoration: underline; }

            /* 底部状态栏 */
            .rm-footer {
                display: flex; align-items: center; gap: 16px; padding: 10px 16px;
                border-top: 1px solid rgba(102,192,244,.1); margin-top: 10px;
                font-size: 12px; color: #8f98a0; flex-shrink: 0;
            }
            .rm-footer label { cursor: pointer; display: inline-flex; align-items: center; gap: 6px; user-select: none; transition: color .15s; font-size: 13px; }
            .rm-footer label:hover { color: #66c0f4; }
            .rm-footer input[type="checkbox"] { accent-color: #66c0f4; cursor: pointer; }
            .rm-status-bar {
                flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
                text-align: right; color: #b0c2d0; font-family: Consolas, Monaco, monospace;
            }
            .rm-status-bar a { color: #66c0f4; text-decoration: none; }

            .rm-ok { color: #5fd75f; font-weight: 600; }
            .rm-err { color: #ff6b6b; font-weight: 600; }
            .rm-warn { color: #ffa94d; font-weight: 600; }
            .rm-prog { color: #66c0f4; font-weight: 700; }

            #remove_btn_floating {
                position: fixed; right: 24px; bottom: 24px; z-index: 99999;
                background: linear-gradient(135deg, #4a90d9 0%, #66c0f4 100%); color: #fff !important;
                padding: 10px 18px; border-radius: 24px; cursor: pointer; font-weight: 700;
                text-decoration: none !important; font-size: 13px;
                box-shadow: 0 4px 16px rgba(102,192,244,.5), inset 0 1px 0 rgba(255,255,255,.35);
                transition: all .2s; letter-spacing: .5px;
            }
            #remove_btn_floating:hover { transform: translateY(-2px); box-shadow: 0 6px 20px rgba(102,192,244,.7), inset 0 1px 0 rgba(255,255,255,.5); }
        `);
    }

    // ============================================================
    // 11. 启动
    // ============================================================

    function init() {
        resolveIdentityFast();
        injectStyles();
        buildModal();
        bindModalEvents();

        if (!injectMenuButton()) {
            const btn = document.createElement('a');
            btn.id = 'remove_btn_floating';
            btn.textContent = '⚡ 一键移除';
            btn.addEventListener('click', onMenuClick);
            document.body.appendChild(btn);
        }

        injectAppPageButton();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
