/**
 * 设置 → WorkBuddy 模型网关（Client 半）。
 *
 * 三条来自真实故障的硬约束：
 *
 * 1. **主题 token 必须用真实存在的那几个。** DSH 的 Theme 只注册了
 *    `--dsw-alias-label-primary/secondary/tertiary`、`--dsw-alias-bg-base/layer-1/
 *    layer-2/overlay`、`--dsw-alias-border-l1/l2`、`--dsw-alias-brand-primary` 与
 *    几个 `state-*`。写别的名字不会报错，只会**静默回退**，界面看起来"没样式"。
 *
 * 2. **掩码绝不可复制。** 掩码里的 `…`（U+2026）放进 HTTP 头会让客户端抛
 *    `Cannot convert argument to a ByteString … value of 8230`。所以掩码是 `*` 号、
 *    不提供复制；只有明文（reveal 之后）才有复制按钮。
 *
 * 3. **地址要给成品。** 每种协议该填什么都算好了，用户点一下复制就行。
 *
 * 这一版的模型配置是「勾选清单」：**没有策略模式**，用户直接勾要暴露哪些
 * （账号, 模型）组合，列表就返回哪些。重名的模型名后面自动挂账号后缀。
 */

window.__ModuleLoader__.load({
  id: 'dsh-connect-workbuddy-gateway',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef, useMemo } = React

    const NS = 'workbuddy-gateway'
    const ADMIN = '/plugins/dsh-connect-workbuddy-gateway'

    /* ── 文案 ───────────────────────────────────────────────────────── */

    const TEXT = {
      zh: {
        title: 'WorkBuddy 模型网关',
        subtitle: '本机任意应用都能用这些 WorkBuddy 模型。每把 API key 勾选自己对外开放的模型。',
        endpoints: '接口地址',
        endpointsHint: '按你用的客户端选一行，复制「Base URL」填进去即可。',
        requestUrl: '实际请求',
        root: '网关根地址',
        keys: 'API keys',
        addKey: '新建 key',
        noKeys: '还没有 key。点「新建 key」创建第一把。',
        reveal: '显示明文',
        rotate: '重置',
        remove: '删除',
        label: '名称',
        labelPlaceholder: '例如：Codex CLI',
        models: '对外提供的模型',
        modelsHint: '勾选要暴露给这个 key 的模型。同名模型会自动加账号后缀区分。',
        currentDefault: '默认账号',
        pickAccount: '选择账号',
        allAccounts: '全部账号（默认）',
        groupDefault: '默认账号（跟随插件设置）',
        unavailable: '个账号当前不可用',
        unavailableHint: '上游判定这些账号暂时不能用，已从可勾选列表移除；恢复后会自动回来。',
        healthFresh: '账号状态读取于',
        healthStale: '尚未读到上游账号状态',
        brokenSelections: '其中 {n} 个模型所用的账号当前不可用，请求会失败；账号恢复后会自动生效。',
        autoRefresh: '每 30 秒自动刷新',
        storage: '存储位置',
        storageHint: 'API key 与模型勾选存在这个目录的 keys.json 里。留空则用默认目录。',
        storageCurrent: '当前目录',
        storageFile: '配置文件',
        storageDefault: '默认',
        storagePlaceholder: '留空 = 默认（{name}）',
        storageHintRelative: '相对路径基于 DSH 主目录；也可以填绝对路径。',
        storageSave: '保存目录',
        storageSaved: '已保存，插件会重新加载以生效',
        storageWarn: '换目录后，原目录里的 key 不会自动带过来。',
        storageEmptyUses: '留空时使用默认目录：',
        /* 监听端口 */
        port: '监听端口',
        portHint: '网关自己监听这个端口，base URL 固定为它，不随 DSH 的端口变化。',
        portCurrent: '当前端口',
        portListening: '正在监听',
        portNotListening: '未在监听',
        portSave: '保存端口',
        portSaved: '已保存，插件会重新加载',
        portPlaceholder: '例如 8790',
        portRange: '填 1–65535 之间的整数。改动后下游应用的 base URL 也要跟着改。',
        portBusy: '端口被占用',
        portBusyHint: '换一个端口后保存。网关不会自己换端口，因为那样 base URL 会变。',
        /* 局域网分享 */
        lan: '局域网访问',
        lanHint: '打开后同一网段的其他设备（手机、平板、另一台电脑）可以用本机 IP 调用这套 API。',
        lanOff: '未开启（只有本机能访问）',
        lanOn: '已开启',
        lanEnable: '允许局域网访问',
        lanDisable: '关闭局域网访问',
        lanAddresses: '本机局域网地址',
        lanNoAddress: '没探测到局域网地址 —— 检查这台机器是否连着网络，或自己查一下本机 IP。',
        lanEndpoints: '其他设备填这些地址',
        lanCopy: '复制',
        lanWarn: '开启后同一网段的设备都能访问这个端口。它们仍然需要 API key，设置页接口也只接受本机请求（它们改不了配置、看不到 key）。',
        lanChanged: '已保存，插件会重新加载',
        lanChoose: '有多个地址时选「其他设备能 ping 通本机」的那个。',
        lanKeyHint: '把 key 发给别人等于把额度分给他用 —— 按需新建一把只勾必要模型的 key。',
        /* 浏览器来源校验 */
        origin: '网页来源校验',
        originHint: '网关只认 API key，没有 DSH 的同源检查。这里决定「哪些网页可以调用它」——命令行客户端不发 Origin 头，不受影响。',
        originCurrent: '当前策略',
        originUnsafe: '宽松',
        originSave: '保存策略',
        originSaved: '已保存，插件会重新加载',
        originNoOrigin: 'curl、SDK、Codex、Claude Code 这类客户端不发 Origin 头，任何策略下都能正常用。',
        /* 局域网配对 */
        pairing: '共享给其他设备',
        pairingHint: '另一台设备装上本插件后会自动发现这台机器，在这里批准一次即可。',
        pairingOff: '需要先打开「局域网访问」',
        pairingNone: '暂无待批准的请求',
        pairingNoneHint: '让对方在那台设备上点「查找本机的网关」。',
        pairingFrom: '来自',
        pairingExpires: '过期于',
        pairingApprove: '批准并分享',
        pairingDeny: '拒绝',
        pairingPickKey: '用哪把 key 的模型分享',
        pairingPickModels: '勾选要分享的模型',
        pairingShare: '确认分享',
        pairingCancel: '取消',
        pairingDone: '已批准，对方的设备会自动收到',
        pairingNewKeyNote: '会为这次分享新建一把专用 key，撤销它不影响你自己的 key。',
        pairingDiscovery: '发现端口',
        pairingShareName: '本机名称',
        pairingShareNameHint: '对方在列表里会看到这个名字，留空则只显示 IP。',
        pairingSaveName: '保存名称',
        pairingRefresh: '刷新',
        pairingRefreshing: '刷新中…',
        pairingAutoHint: '页面每 10 秒自动检查一次',
        /* 已分享的凭据 */
        shares: '已分享出去的凭据',
        sharesEmpty: '还没有分享给任何设备',
        shareDevice: '设备',
        shareAddress: '地址',
        shareWhen: '分享于',
        shareRevoke: '撤销分享',
        shareRevoking: '撤销中…',
        shareKeyNote: '撤销会**同时删除**那把专用 key（它唯一的用途就是给这台设备）。',
        shareAndKey: '同时删除 key',
        unknownDevice: '未知设备',
        pairingRetry: '这个申请已失效，请重新申请',
        peersRetry: '重新申请',
        /* 运行模式 */
        mode: '运行模式',
        modeHint: '两种角色做的事完全不同，配置项也不重叠。切换后插件会重启。',
        modeUpstream: '从上游插件获取',
        modeClient: '接入其他设备',
        modeUpstreamDetail: '读本机的 dsh-connect-workbuddy，按 API key 对外提供 HTTP API。',
        modeClientDetail: '连另一台电脑上本插件的网关，用它的模型；本机不对外分享任何东西。',
        modeSwitch: '切换',
        modeSwitching: '切换中…',
        /* 接收方：接入其他设备 */
        peers: '接入其他设备的网关',
        peersHint: '在局域网里找到运行本插件、并已开启分享的电脑，申请一次即可接入它的模型。',
        peersScan: '查找网关',
        peersScanning: '查找中…',
        peersFound: '找到的网关',
        peersNone: '没找到。确认那台电脑开了「局域网访问」，且和本机在同一个网络。',
        peersRequest: '申请接入',
        peersWaiting: '已申请，等待那台电脑上的人批准',
        peersWaitingHint: '让 ta 打开设置页，在「共享给其他设备」里点批准。批准后点下面的按钮。',
        peersClaim: '我已获得批准',
        peersClaiming: '领取中…',
        peersConnected: '已接入',
        peersRemove: '断开',
        peersRefresh: '刷新模型',
        peersEmpty: '还没有接入任何网关',
        peersEmptyHint: '点「查找网关」开始。',
        peersModels: '个模型',
        peersLocalOnly: '接入后，这些模型会出现在本插件的模型来源里。',
        peersManual: '手动输入地址',
        peersManualHint: '广播被路由器拦住时（AP 隔离、跨网段），直接填对方的地址。',
        peersManualPlaceholder: '192.168.31.107:8790',
        peersDiagnose: '为什么找不到',
        peersDiagnosing: '检查中…',
        peersChecks: '检查结果',
        localAddresses: '本机地址',
        selected: '已选',
        noneSelected: '还没有勾选任何模型，这把 key 暂时不能用。',
        willExpose: '客户端会看到',
        save: '保存',
        saved: '已保存',
        enabled: '启用',
        loading: '正在读取配置…',
        copy: '复制',
        copied: '已复制',
        secretHidden: '点「显示明文」后才有可复制的内容',
        secretCopied: '明文只在这个页面显示，刷新后需要重新点开',
        confirmRemove: '删除后这把 key 立即失效，且无法恢复。确定删除？',
        created: '已创建新 key，明文如下。请立刻复制保存 —— 关掉这个提示后需要重新点「显示明文」。',
        dismiss: '我知道了',
        guide: '怎么用',
        guideHint: '把上面某一行的 Base URL 和任意一把 key 的明文填进客户端。',
        errorTitle: '出错了',
        configPath: '配置文件',
        search: '搜索模型…',
        selectAll: '全选当前',
        clearAll: '清空',
        reasoning: '推理',
        noEfforts: '上游未声明推理档',
        regionCn: '国内版',
        regionGlobal: '国际版',
        dupSuffix: '重名后缀',
        dupSuffixHint: '纯英文账号名直接用昵称，否则用序号。',
        accountSafe: '可直接用昵称作后缀',
        accountUnsafe: '昵称含非 ASCII，将用序号',
      },
      en: {
        title: 'WorkBuddy Gateway',
        subtitle: 'Any app on this machine can use these WorkBuddy models. Each API key picks the models it exposes.',
        endpoints: 'Endpoints',
        endpointsHint: 'Pick the row for your client and copy its Base URL.',
        requestUrl: 'Actual request',
        root: 'Gateway root',
        keys: 'API keys',
        addKey: 'New key',
        noKeys: 'No keys yet. Use "New key" to create the first one.',
        reveal: 'Show secret',
        rotate: 'Rotate',
        remove: 'Delete',
        label: 'Label',
        labelPlaceholder: 'e.g. Codex CLI',
        models: 'Models this key serves',
        modelsHint: 'Tick the models this key should expose. Duplicate names get an account suffix.',
        currentDefault: 'Default account',
        pickAccount: 'Pick an account',
        allAccounts: 'All accounts (default)',
        groupDefault: 'Default account (follows the plugin)',
        unavailable: 'accounts unavailable right now',
        unavailableHint: 'The upstream marks these accounts unusable, so they are not offered for ticking. They return automatically once healthy.',
        healthFresh: 'Account state read at',
        healthStale: 'No upstream account state yet',
        brokenSelections: '{n} of these models use an account that is unavailable right now, so requests will fail until it recovers.',
        autoRefresh: 'Refreshes every 30 s',
        storage: 'Storage',
        storageHint: 'API keys and model selections live in keys.json under this directory. Leave empty for the default.',
        storageCurrent: 'Current directory',
        storageFile: 'Config file',
        storageDefault: 'default',
        storagePlaceholder: 'Empty = default ({name})',
        storageHintRelative: 'A relative path is resolved against the DSH home; an absolute path is used as-is.',
        storageSave: 'Save directory',
        storageSaved: 'Saved; the plugin reloads to apply it',
        storageWarn: 'Keys in the previous directory are not copied over.',
        storageEmptyUses: 'Empty uses the default directory:',
        /* Listening port */
        port: 'Listen port',
        portHint: 'The gateway listens on this port itself, so the base URL stays here and does not follow the DSH port.',
        portCurrent: 'Current port',
        portListening: 'listening',
        portNotListening: 'not listening',
        portSave: 'Save port',
        portSaved: 'Saved; the plugin reloads to apply it',
        portPlaceholder: 'e.g. 8790',
        portRange: 'An integer from 1 to 65535. Downstream apps need their base URL updated after a change.',
        portBusy: 'Port in use',
        portBusyHint: 'Pick another port and save. The gateway will not move on its own, because that would change the base URL.',
        /* LAN sharing */
        lan: 'LAN access',
        lanHint: 'When on, other devices on the same network (phone, tablet, another computer) can call this API using this machine\'s IP.',
        lanOff: 'Off (this machine only)',
        lanOn: 'On',
        lanEnable: 'Allow LAN access',
        lanDisable: 'Turn off LAN access',
        lanAddresses: 'This machine\'s LAN addresses',
        lanNoAddress: 'No LAN address detected - check the machine is on a network, or look up its IP yourself.',
        lanEndpoints: 'Other devices use these',
        lanCopy: 'Copy',
        lanWarn: 'With this on, anything on the same network can reach this port. They still need an API key, and the settings routes stay loopback-only, so they cannot change configuration or read keys.',
        lanChanged: 'Saved; the plugin reloads to apply it',
        lanChoose: 'With several addresses, pick the one other devices can ping.',
        lanKeyHint: 'Handing over a key means handing over your quota - create a key that only ticks the models that person needs.',
        /* Origin policy */
        origin: 'Browser origin check',
        originHint: 'The gateway checks only the API key, with no DSH same-origin gate. This decides which web pages may call it; command-line clients send no Origin header and are unaffected.',
        originCurrent: 'Current policy',
        originUnsafe: 'permissive',
        originSave: 'Save policy',
        originSaved: 'Saved; the plugin reloads to apply it',
        originNoOrigin: 'curl, SDKs, Codex and Claude Code send no Origin header, so they work under any policy.',
        /* LAN pairing */
        pairing: 'Share with other devices',
        pairingHint: 'Another device with this plugin installed discovers this machine automatically; approve once here.',
        pairingOff: 'Turn on LAN access first',
        pairingNone: 'No pending requests',
        pairingNoneHint: 'Have that device press "Find gateways on this network".',
        pairingFrom: 'from',
        pairingExpires: 'expires',
        pairingApprove: 'Approve and share',
        pairingDeny: 'Deny',
        pairingPickKey: 'Share models from which key',
        pairingPickModels: 'Tick the models to share',
        pairingShare: 'Confirm share',
        pairingCancel: 'Cancel',
        pairingDone: 'Approved; the other device receives it automatically',
        pairingNewKeyNote: 'A dedicated key is created for this share; revoking it leaves your own key alone.',
        pairingDiscovery: 'Discovery port',
        pairingShareName: 'Machine name',
        pairingShareNameHint: 'Other devices see this in their list; leave empty to show only the IP.',
        pairingSaveName: 'Save name',
        pairingRefresh: 'Refresh',
        pairingRefreshing: 'Refreshing...',
        pairingAutoHint: 'Checked automatically every 10 s',
        /* Issued credentials */
        shares: 'Shared credentials',
        sharesEmpty: 'Nothing has been shared yet',
        shareDevice: 'Device',
        shareAddress: 'Address',
        shareWhen: 'Shared at',
        shareRevoke: 'Revoke',
        shareRevoking: 'Revoking...',
        shareKeyNote: 'Revoking also deletes that dedicated key, whose only purpose was this device.',
        shareAndKey: 'and delete the key',
        unknownDevice: 'unknown device',
        pairingRetry: 'This request expired; start a new one',
        peersRetry: 'Request again',
        /* Run mode */
        mode: 'Run mode',
        modeHint: 'The two roles do different things, and their settings do not overlap. Switching reloads the plugin.',
        modeUpstream: 'Serve from the upstream plugin',
        modeClient: 'Connect to another device',
        modeUpstreamDetail: 'Reads this machine\'s dsh-connect-workbuddy and serves an HTTP API per API key.',
        modeClientDetail: 'Connects to another computer running this plugin; shares nothing from this machine.',
        modeSwitch: 'Switch',
        modeSwitching: 'Switching...',
        /* Client side */
        peers: 'Gateways to connect to',
        peersHint: 'Find a computer on the LAN that runs this plugin with sharing on, then request access once.',
        peersScan: 'Find gateways',
        peersScanning: 'Searching...',
        peersFound: 'Gateways found',
        peersNone: 'Nothing found. Check that machine has LAN access on and is on the same network.',
        peersRequest: 'Request access',
        peersWaiting: 'Requested; waiting for approval on that machine',
        peersWaitingHint: 'Ask them to open settings and approve under "Share with other devices", then press the button below.',
        peersClaim: 'I have been approved',
        peersClaiming: 'Claiming...',
        peersConnected: 'Connected',
        peersRemove: 'Disconnect',
        peersRefresh: 'Refresh models',
        peersEmpty: 'No gateways connected yet',
        peersEmptyHint: 'Press "Find gateways" to start.',
        peersModels: 'models',
        peersLocalOnly: 'Once connected, those models become a model source for this plugin.',
        peersManual: 'Enter an address',
        peersManualHint: 'When a router blocks broadcast (AP isolation, different subnet), type the other machine\'s address.',
        peersManualPlaceholder: '192.168.31.107:8790',
        peersDiagnose: 'Why was nothing found',
        peersDiagnosing: 'Checking...',
        peersChecks: 'Checks',
        localAddresses: 'This machine',
        selected: 'selected',
        noneSelected: 'No models ticked yet, so this key cannot be used.',
        willExpose: 'The client will see',
        save: 'Save',
        saved: 'Saved',
        enabled: 'Enabled',
        loading: 'Reading configuration…',
        copy: 'Copy',
        copied: 'Copied',
        secretHidden: 'Use "Show secret" to get something copyable',
        secretCopied: 'The secret stays on this page only; reopen it after a refresh',
        confirmRemove: 'The key stops working immediately and cannot be recovered. Delete it?',
        created: 'New key created. Copy the secret now — after dismissing this you will need "Show secret" again.',
        dismiss: 'Got it',
        guide: 'How to use',
        guideHint: 'Paste one Base URL above and any key’s secret into your client.',
        errorTitle: 'Something failed',
        configPath: 'Config file',
        search: 'Search models…',
        selectAll: 'Select all shown',
        clearAll: 'Clear',
        reasoning: 'Reasoning',
        noEfforts: 'upstream declares no effort levels',
        regionCn: 'CN',
        regionGlobal: 'Intl',
        dupSuffix: 'Duplicate suffix',
        dupSuffixHint: 'An ASCII account name is used as-is; anything else falls back to an ordinal.',
        accountSafe: 'name is usable as a suffix',
        accountUnsafe: 'non-ASCII name, will use an ordinal',
      },
    }

    function texts() {
      return (typeof navigator === 'object' && /^zh/i.test(navigator.language ?? '')) ? TEXT.zh : TEXT.en
    }

    /* ── 样式：只用真实注册的 token ─────────────────────────────────── */

    const CSS = `
.wbg{display:flex;flex-direction:column;gap:20px;padding:2px 0 32px;color:var(--dsw-alias-label-primary,#1a1a1a);font-size:13px;line-height:1.6}
.wbg *{box-sizing:border-box}
.wbg-head{display:flex;flex-direction:column;gap:6px}
.wbg-h1{font-size:17px;font-weight:600;margin:0;letter-spacing:-.01em}
.wbg-sub{color:var(--dsw-alias-label-secondary,#666);margin:0;font-size:12.5px}
.wbg-sec-title{font-size:13px;font-weight:600;margin:0}
.wbg-card{border:1px solid var(--dsw-alias-border-l1,#e3e3e3);border-radius:12px;padding:16px 18px;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;gap:12px}
.wbg-card-soft{background:var(--dsw-alias-bg-layer-2,#f6f6f6);border-style:dashed}
.wbg-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.wbg-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;word-break:break-all;line-height:1.5}
.wbg-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1,#e3e3e3);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);border-radius:8px;padding:5px 12px;font-size:12px;cursor:pointer;font-family:inherit;line-height:1.5;transition:background .12s,border-color .12s,opacity .12s;white-space:nowrap}
.wbg-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,#f2f2f2);border-color:var(--dsw-alias-border-l2,#cfcfcf)}
.wbg-btn:disabled{opacity:.45;cursor:default}
.wbg-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2f6df6);outline-offset:1px}
.wbg-btn-primary{background:var(--dsw-alias-brand-primary,#2f6df6);border-color:transparent;color:#fff;font-weight:500}
.wbg-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary,#2f6df6);filter:brightness(1.08)}
.wbg-btn-danger{color:var(--dsw-alias-state-error-primary,#d1242f)}
.wbg-btn-danger:hover:not(:disabled){background:var(--dsw-alias-state-error-primary,#d1242f);border-color:transparent;color:#fff}
.wbg-btn-sm{padding:3px 9px;font-size:11.5px;border-radius:7px}
.wbg-input,.wbg-select{appearance:none;border:1px solid var(--dsw-alias-border-l1,#e3e3e3);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);border-radius:8px;padding:6px 10px;font-size:12.5px;font-family:inherit;max-width:100%;line-height:1.5}
.wbg-input:focus,.wbg-select:focus{outline:2px solid var(--dsw-alias-brand-primary,#2f6df6);outline-offset:-1px;border-color:transparent}
.wbg-select{cursor:pointer}
.wbg-hint{color:var(--dsw-alias-label-secondary,#666);font-size:12px;margin:0}
.wbg-caption{color:var(--dsw-alias-label-tertiary,#8a8a8a);font-size:11.5px;margin:0}
.wbg-warn{color:var(--dsw-alias-state-warn-primary,#9a6700);font-size:12px;margin:0}
.wbg-list{display:flex;flex-direction:column;gap:12px}
.wbg-ep{display:grid;grid-template-columns:minmax(120px,1fr) minmax(0,2.2fr) auto;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1,#eee)}
.wbg-ep:first-of-type{border-top:none;padding-top:2px}
.wbg-ep-name{font-weight:500;font-size:12.5px}
.wbg-ep-hint{color:var(--dsw-alias-label-tertiary,#8a8a8a);font-size:11.5px;display:block}
.wbg-ep-url{min-width:0}
.wbg-ep-url code{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wbg-item{border:1px solid var(--dsw-alias-border-l1,#e3e3e3);border-radius:11px;padding:14px 16px;display:flex;flex-direction:column;gap:11px;background:var(--dsw-alias-bg-base,#fff);transition:border-color .12s}
.wbg-item:hover{border-color:var(--dsw-alias-border-l2,#cfcfcf)}
.wbg-item-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wbg-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary,#b0b0b0)}
.wbg-dot-on{background:var(--dsw-alias-state-success-primary,#1a7f37);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#1a7f37) 18%,transparent)}
.wbg-badge{font-size:11px;padding:1.5px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,#e3e3e3);color:var(--dsw-alias-label-secondary,#666);white-space:nowrap}
.wbg-badge-count{color:var(--dsw-alias-brand-primary,#2f6df6);border-color:currentColor}
.wbg-badge-global{color:var(--dsw-alias-brand-primary,#2f6df6);border-color:currentColor}
.wbg-badge-cn{color:var(--dsw-alias-state-success-primary,#1a7f37);border-color:currentColor}
.wbg-badge-ok{color:var(--dsw-alias-state-success-primary,#1a7f37);border-color:currentColor}
.wbg-badge-warn{color:var(--dsw-alias-state-error-primary,#c0392b);border-color:currentColor}
.wbg-secret{display:flex;align-items:center;gap:8px;background:var(--dsw-alias-bg-layer-2,#f6f6f6);border:1px solid var(--dsw-alias-border-l1,#eee);border-radius:8px;padding:8px 11px}
.wbg-secret code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#666);letter-spacing:.3px}
.wbg-secret-live code{color:var(--dsw-alias-label-primary,#1a1a1a);letter-spacing:0}
.wbg-grow{flex:1;min-width:120px}
.wbg-spacer{flex:1}
.wbg-picker{border:1px solid var(--dsw-alias-border-l1,#e3e3e3);border-radius:9px;background:var(--dsw-alias-bg-base,#fff);max-height:320px;overflow-y:auto;display:flex;flex-direction:column}
.wbg-picker-head{position:sticky;top:0;z-index:1;display:flex;gap:8px;align-items:center;padding:8px 10px;background:var(--dsw-alias-bg-layer-2,#f6f6f6);border-bottom:1px solid var(--dsw-alias-border-l1,#eee)}
.wbg-group{border-top:1px solid var(--dsw-alias-border-l1,#eee)}
.wbg-group:first-child{border-top:none}
      .wbg-group-title{display:flex;align-items:center;gap:8px;padding:7px 10px;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#666);background:var(--dsw-alias-bg-layer-2,#fafafa)}
.wbg-opt{display:flex;align-items:center;gap:9px;padding:6px 10px 6px 22px;cursor:pointer;border-radius:6px}
.wbg-opt:hover{background:var(--dsw-alias-bg-layer-2,#f6f6f6)}
.wbg-opt-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.wbg-opt-meta{color:var(--dsw-alias-label-tertiary,#8a8a8a);font-size:11px;white-space:nowrap}
.wbg-chips{display:flex;flex-wrap:wrap;gap:6px}
.wbg-chip{display:inline-flex;align-items:center;gap:6px;font-size:11px;padding:2px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,#f2f2f2);border:1px solid var(--dsw-alias-border-l1,#e8e8e8);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.wbg-chip-x{cursor:pointer;color:var(--dsw-alias-label-tertiary,#999);font-weight:700;line-height:1}
.wbg-chip-x:hover{color:var(--dsw-alias-state-error-primary,#d1242f)}
.wbg-code{background:var(--dsw-alias-bg-layer-2,#f6f6f6);border:1px solid var(--dsw-alias-border-l1,#eee);border-radius:8px;padding:11px 13px;overflow-x:auto;white-space:pre;margin:0;font-size:11.5px;line-height:1.7}
.wbg-alert{display:flex;gap:10px;align-items:flex-start;border-radius:10px;padding:11px 13px;font-size:12px;border:1px solid transparent}
.wbg-alert-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 9%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 30%,transparent);color:var(--dsw-alias-state-error-primary,#d1242f)}
.wbg-alert-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6700) 9%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6700) 28%,transparent);color:var(--dsw-alias-state-warn-primary,#9a6700)}
.wbg-alert-icon{flex:none;font-weight:700;line-height:1.4}
.wbg-alert-body{flex:1;min-width:0}
.wbg-modal-mask{position:fixed;inset:0;background:rgba(0,0,0,.42);display:flex;align-items:center;justify-content:center;z-index:60;padding:24px}
.wbg-modal{background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);border:1px solid var(--dsw-alias-border-l2,#cfcfcf);border-radius:14px;box-shadow:0 18px 48px rgba(0,0,0,.24);width:min(560px,100%);padding:20px 22px;display:flex;flex-direction:column;gap:14px}
.wbg-modal h3{margin:0;font-size:15px;font-weight:600}
.wbg-modal-actions{display:flex;justify-content:flex-end;gap:8px}
@media (max-width:720px){
  .wbg-ep{grid-template-columns:1fr;gap:6px}
}
`

    /* ── 数据访问 ───────────────────────────────────────────────────── */

    async function adminGet(path) {
      const response = await fetch(`${ADMIN}${path}`, { headers: { Accept: 'application/json' } })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      return body
    }

    async function adminPost(path, payload) {
      const response = await fetch(`${ADMIN}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      })
      const body = await response.json().catch(() => ({}))
      /*
       * 202 不是失败：配对领取用它表示「那台机器上还没人批准」，是正常中间态。
       * 当成错误抛出去，界面会显示一条红色报错 —— 而用户其实什么都没做错，
       * 只需要等对方点一下。
       */
      if (response.status === 202) return body
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      return body
    }

    /* ── 小组件 ─────────────────────────────────────────────────────── */

    function CopyButton({ value, t, small }) {
      const [done, setDone] = useState(false)
      const timer = useRef(undefined)
      useEffect(() => () => { if (timer.current !== undefined) clearTimeout(timer.current) }, [])
      const copy = useCallback(() => {
        const finish = () => {
          setDone(true)
          timer.current = setTimeout(() => setDone(false), 1500)
        }
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(value).then(finish, finish)
          return
        }
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        try { document.execCommand('copy') } catch {}
        document.body.removeChild(area)
        finish()
      }, [value])
      return h('button', {
        type: 'button',
        className: `wbg-btn${small === true ? ' wbg-btn-sm' : ''}`,
        onClick: copy,
        'aria-label': `${t.copy} ${value}`,
      }, done ? t.copied : t.copy)
    }

    function EndpointRow({ entry, t }) {
      return h('div', { className: 'wbg-ep' },
        h('div', null,
          h('span', { className: 'wbg-ep-name' }, entry.name),
          h('span', { className: 'wbg-ep-hint' }, entry.hint)),
        h('div', { className: 'wbg-ep-url' },
          h('code', { className: 'wbg-mono', title: entry.baseUrl }, entry.baseUrl),
          h('span', { className: 'wbg-caption' }, `${t.requestUrl}: ${entry.requestUrl}`)),
        h(CopyButton, { value: entry.baseUrl, t, small: true }),
      )
    }

    function SecretDialog({ secret, t, onClose, intro }) {
      useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      return h('div', {
        className: 'wbg-modal-mask',
        role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose() },
      },
        h('div', { className: 'wbg-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t.reveal },
          h('h3', null, t.reveal),
          h('p', { className: 'wbg-hint' }, intro ?? t.secretCopied),
          h('div', { className: 'wbg-secret wbg-secret-live' },
            h('code', { className: 'wbg-mono' }, secret),
            h(CopyButton, { value: secret, t }),
          ),
          h('div', { className: 'wbg-modal-actions' },
            h('button', { type: 'button', className: 'wbg-btn wbg-btn-primary', onClick: onClose }, t.dismiss),
          ),
        ),
      )
    }

    /**
     * 模型勾选器：按账号分组，组内列出该组可选的模型。
     *
     * 分组是刻意的：用户的心智模型是「哪个账号能跑哪个模型」，而不是
     * 「模型属于哪个 provider」。每组第一行是「默认账号」（`accountId: ''`，
     * 走宿主通道，账号池/换号都生效）。
     */
    function ModelPicker({ available, accounts, selected, onChange, t }) {
      const [query, setQuery] = useState('')

      /* 勾选键：`accountId\u0000modelId`，与后端 normalizeSelections 一致。 */
      /*
       * 一条勾选的稳定身份。
       *
       * **必须带 region。** 默认账号在两个区的 `accountId` 都是 `''`；只按
       * `(accountId, modelId)` 去重，勾「国内版默认账号的 X」时「国际版默认账号
       * 的 X」会跟着变成选中状态 —— 用户要的就是区分这两个。
       */
      const keyOf = (accountId, modelId, region) => `${accountId}\u0000${modelId}\u0000${region ?? ''}`
      const keyOfRow = (row) => keyOf(row.accountId ?? '', row.modelId, row.region)
      const selectedKeys = useMemo(
        () => new Set(selected.map(keyOfRow)),
        [selected],
      )

      /*
       * 分组顺序与标题。
       *
       * 用户反馈「默认账号把国内的国际的都放到一起了，不便区分」——所以默认账号也
       * **按区域拆成两组**。分组键带上区域前缀（`cn:` / `global:`），于是同一个
       * 「默认账号」在两个区是两个独立分组，各列各的模型。
       *
       * 不可用账号（上游限流/停权）由 `/state` 的 `available` 表筛掉了，所以这里
       * 不需要再过滤一次；`unavailable` 只在页头提示，避免用户以为账号丢了。
       */
      const groups = useMemo(() => {
        const needle = query.trim().toLowerCase()
        const match = (model) => needle === ''
          || model.modelId.toLowerCase().includes(needle)
          || (model.displayName ?? '').toLowerCase().includes(needle)

        const byGroup = new Map()
        const push = (groupKey, row) => {
          if (!byGroup.has(groupKey)) byGroup.set(groupKey, [])
          byGroup.get(groupKey).push(row)
        }
        const accountById = new Map(accounts.map((account) => [account.id, account]))

        for (const model of available) {
          if (!match(model)) continue
          if ((model.accountId ?? '') === '') {
            /* 默认账号：按区域分开。 */
            push(`default:${model.region ?? 'cn'}`, { ...model, accountId: '' })
            continue
          }
          const account = accountById.get(model.accountId)
          push(
            `account:${model.accountId}`,
            { ...model, accountName: account?.name ?? model.accountName ?? model.accountId.slice(0, 8) },
          )
        }

        const order = { cn: 0, global: 1 }
        return [...byGroup.entries()]
          .map(([groupKey, models]) => {
            const [kind, id] = groupKey.split(':')
            const region = kind === 'default' ? id : (accountById.get(id)?.region ?? 'cn')
            return {
              groupKey,
              kind,
              region,
              accountId: kind === 'default' ? '' : id,
              accountName: kind === 'default' ? null : (accountById.get(id)?.name ?? id.slice(0, 8)),
              models,
              /* 排序：默认账号在前，然后国内版、国际版。 */
              sort: (kind === 'default' ? 0 : 10) + (order[region] ?? 9),
            }
          })
          .sort((a, b) => (a.sort - b.sort) || String(a.accountName ?? '').localeCompare(String(b.accountName ?? '')))
      }, [available, accounts, query])

      const toggle = (group, model) => {
        const key = keyOf(group.accountId, model.modelId, group.region)
        if (selectedKeys.has(key)) {
          onChange(selected.filter((row) => keyOfRow(row) !== key))
          return
        }
        onChange([
          ...selected,
          {
            accountId: group.accountId,
            region: group.region,
            modelId: model.modelId,
            displayName: model.displayName,
            ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
            ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
            reasoningEfforts: model.reasoningEfforts ?? [],
            inputModalities: model.inputModalities ?? ['text'],
          },
        ])
      }

      const selectAllShown = () => {
        const added = [...selected]
        const have = new Set(added.map(keyOfRow))
        for (const group of groups) {
          for (const model of group.models) {
            const key = keyOf(group.accountId, model.modelId, group.region)
            if (have.has(key)) continue
            have.add(key)
            added.push({
              accountId: group.accountId,
              region: group.region,
              modelId: model.modelId,
              displayName: model.displayName,
              ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
              ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
              reasoningEfforts: model.reasoningEfforts ?? [],
              inputModalities: model.inputModalities ?? ['text'],
            })
          }
        }
        onChange(added)
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { className: 'wbg-row' },
          h('input', {
            className: 'wbg-input wbg-grow',
            placeholder: t.search,
            value: query,
            'aria-label': t.search,
            onChange: (event) => setQuery(event.target.value),
          }),
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-sm', onClick: selectAllShown }, t.selectAll),
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-sm', onClick: () => onChange([]) }, t.clearAll),
        ),
        h('div', { className: 'wbg-picker' },
          groups.length === 0
            ? h('p', { className: 'wbg-hint', style: { padding: 12 } }, t.noneSelected)
            : groups.map((group) => h('div', { key: group.groupKey, className: 'wbg-group' },
              h('div', { className: 'wbg-group-title' },
                h('span', null, group.kind === 'default' ? t.groupDefault : group.accountName),
                /* 区域徽标：默认账号也带，用户才分得清国内的与国外的。 */
                h('span', { className: group.region === 'global' ? 'wbg-badge wbg-badge-global' : 'wbg-badge' },
                  group.region === 'global' ? t.regionGlobal : t.regionCn),
                h('span', { className: 'wbg-spacer' }),
                h('span', { style: { fontWeight: 400 } }, `${group.models.filter((model) => selectedKeys.has(keyOf(group.accountId, model.modelId, group.region))).length}/${group.models.length}`),
              ),
              group.models.map((model) => {
                const key = keyOf(group.accountId, model.modelId, group.region)
                const checked = selectedKeys.has(key)
                const efforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : []
                return h('label', { key, className: 'wbg-opt' },
                  h('input', { type: 'checkbox', checked, onChange: () => toggle(group, model) }),
                  h('span', { className: 'wbg-opt-label', title: model.modelId }, model.modelId),
                  h('span', { className: 'wbg-opt-meta' },
                    efforts.length === 0 ? '' : `${t.reasoning}: ${efforts.join('/')}`),
                )
              }),
            )),
        ),
      )
    }

    /* ── 单把 key ───────────────────────────────────────────────────── */

    function KeyCard({ entry, state, t, onSave, onDelete, onRotate, onReveal }) {
      const [label, setLabel] = useState(entry.label)
      const [enabled, setEnabled] = useState(entry.enabled)
      const [selections, setSelections] = useState(entry.selections ?? [])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [saved, setSaved] = useState(false)
      const [dialog, setDialog] = useState(undefined)
      const [open, setOpen] = useState(false)

      useEffect(() => {
        setLabel(entry.label)
        setEnabled(entry.enabled)
        setSelections(entry.selections ?? [])
      }, [entry])

      const dirty = label !== entry.label
        || enabled !== entry.enabled
        || JSON.stringify(selections) !== JSON.stringify(entry.selections ?? [])

      const save = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onSave({ id: entry.id, label, enabled, selections })
          setSaved(true)
          setTimeout(() => setSaved(false), 1600)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      const reveal = async () => {
        setBusy(true)
        setError(undefined)
        try {
          const body = await onReveal(entry.id)
          setDialog({ secret: body.secret })
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      const rotate = async () => {
        setBusy(true)
        setError(undefined)
        try {
          const body = await onRotate(entry.id)
          setDialog({ secret: body.secret, intro: t.rotate })
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      const remove = () => {
        if (!window.confirm(t.confirmRemove)) return
        setBusy(true)
        onDelete(entry.id)
          .catch((caught) => setError(String(caught.message ?? caught)))
          .finally(() => setBusy(false))
      }

      const catalog = entry.catalog ?? []
      const count = (entry.selections ?? []).length

      /*
       * 这把 key 里有没有勾着「现在被上游判为不可用」的账号。
       *
       * 不主动删用户的勾选（他可能只是暂时不可用，恢复后该自动回来），但要告诉
       * 他：这些模型现在请求会失败，原因在上游而不是网关。
       */
      const brokenSelections = (entry.selections ?? []).filter((row) => {
        if ((row.accountId ?? '') === '') return false
        const account = (state?.accounts ?? []).find((item) => item.id === row.accountId)
        return account !== undefined && account.available === false
      })

      return h('div', { className: 'wbg-item' },
        h('div', { className: 'wbg-item-head' },
          h('span', { className: `wbg-dot${enabled ? ' wbg-dot-on' : ''}`, 'aria-hidden': true }),
          h('input', {
            className: 'wbg-input wbg-grow',
            value: label,
            placeholder: t.labelPlaceholder,
            'aria-label': t.label,
            onChange: (event) => setLabel(event.target.value),
          }),
          h('span', { className: 'wbg-badge wbg-badge-count' }, `${count} ${t.selected}`),
          h('span', { className: 'wbg-spacer' }),
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-sm', onClick: reveal, disabled: busy }, t.reveal),
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-sm', onClick: rotate, disabled: busy }, t.rotate),
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-sm wbg-btn-danger', onClick: remove, disabled: busy }, t.remove),
        ),

        /* 掩码：纯文本，刻意不配复制按钮（见文件头第 2 条）。 */
        h('div', { className: 'wbg-secret' },
          h('code', { className: 'wbg-mono', 'aria-label': 'masked key' }, entry.masked),
          h('span', { className: 'wbg-caption' }, t.secretHidden),
        ),

        count === 0 ? h('p', { className: 'wbg-warn' }, t.noneSelected) : null,

        /* 勾着不可用账号的模型：不替他删，但要说明「现在调会失败」。 */
        brokenSelections.length === 0 ? null : h('p', { className: 'wbg-warn' },
          t.brokenSelections.replace('{n}', String(brokenSelections.length))),

        /* 用户实际会看到的名字（含重名后缀），让他核对而不是自己推算。 */
        count === 0 ? null : h('div', null,
          h('p', { className: 'wbg-caption', style: { marginBottom: 6 } }, t.willExpose),
          h('div', { className: 'wbg-chips' },
            catalog.slice(0, 24).map((model) => h('span', { key: model.name, className: 'wbg-chip', title: model.modelId },
              model.name,
              model.name === model.modelId ? null : h('span', { className: 'wbg-caption' }, `← ${model.modelId}`),
            )),
            catalog.length > 24 ? h('span', { className: 'wbg-caption' }, `+${catalog.length - 24}`) : null,
          ),
        ),

        h('div', { className: 'wbg-row' },
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-sm', onClick: () => setOpen(!open) },
            `${t.models} (${count})`),
          h('span', { className: 'wbg-spacer' }),
        ),

        open ? h(ModelPicker, {
          available: state?.available ?? [],
          accounts: state?.accounts ?? [],
          selected: selections,
          onChange: setSelections,
          t,
        }) : null,

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),

        h('div', { className: 'wbg-row' },
          h('label', { className: 'wbg-row', style: { gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: enabled,
              onChange: (event) => setEnabled(event.target.checked),
            }),
            h('span', { className: 'wbg-hint' }, t.enabled),
          ),
          h('span', { className: 'wbg-spacer' }),
          saved ? h('span', { className: 'wbg-caption' }, t.saved) : null,
          h('button', {
            type: 'button',
            className: 'wbg-btn wbg-btn-primary',
            onClick: save,
            disabled: busy || !dirty,
          }, t.save),
        ),

        dialog === undefined ? null : h(SecretDialog, {
          secret: dialog.secret,
          intro: dialog.intro,
          t,
          onClose: () => setDialog(undefined),
        }),
      )
    }

    /* ── 存储位置 ───────────────────────────────────────────────────── */

    /**
     * 配置目录卡片：显示当前目录，允许改成任意路径。
     *
     * 「留空」和「填具体值」在这里是两种语义，界面上要说清：
     *   留空  → 跟随默认（目录名与包名一致），升级/换机器都不用管
     *   有值  → 用你指定的那个目录，相对路径基于 DSH 主目录
     */
    function StorageCard({ state, t, onSave }) {
      const paths = state?.paths ?? {}
      const [value, setValue] = useState(
        paths.dataDirIsDefault === false && typeof paths.dataDir === 'string' ? paths.dataDir : '',
      )
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [saved, setSaved] = useState(false)

      /* 外部刷新（每 30 秒）回来时，如果用户没在编辑就跟着更新。 */
      useEffect(() => {
        if (busy || saved) return
        setValue(paths.dataDirIsDefault === false && typeof paths.dataDir === 'string' ? paths.dataDir : '')
      }, [paths.dataDir, paths.dataDirIsDefault])

      const commit = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onSave(value)
          setSaved(true)
          setTimeout(() => setSaved(false), 4000)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      const defaultName = paths.defaultDataDirName ?? 'dsh-connect-workbuddy-gateway'

      return h('div', { className: 'wbg-card wbg-card-soft' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.storage),
          h('span', { className: 'wbg-spacer' }),
          h('span', { className: 'wbg-caption' }, t.storageHint),
        ),

        h('div', { className: 'wbg-field' },
          h('span', null, t.storageCurrent),
          h('code', { className: 'wbg-mono', style: { wordBreak: 'break-all' } }, paths.dataDir ?? '(resolving)'),
        ),
        h('p', { className: 'wbg-caption' },
          `${t.storageFile}: ${paths.configPath ?? ''}`),

        h('div', { className: 'wbg-field' },
          h('span', null, t.storageHintRelative),
          h('input', {
            className: 'wbg-input',
            value,
            placeholder: t.storagePlaceholder.replace('{name}', defaultName),
            'aria-label': t.storage,
            onChange: (event) => setValue(event.target.value),
          }),
        ),

        h('p', { className: 'wbg-caption' }, `${t.storageEmptyUses} ${defaultName}`),
        h('p', { className: 'wbg-warn' }, t.storageWarn),

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),

        h('div', { className: 'wbg-row' },
          saved ? h('span', { className: 'wbg-caption' }, t.storageSaved) : null,
          h('span', { className: 'wbg-spacer' }),
          h('button', {
            type: 'button',
            className: 'wbg-btn wbg-btn-primary',
            onClick: commit,
            disabled: busy,
          }, t.storageSave),
        ),
      )
    }

    /* ── 监听端口 ───────────────────────────────────────────────────── */

    /**
     * 端口卡片。
     *
     * 这里是「base URL 固定」这个需求的落点：端口不再跟着 DSH 走，而是插件自己
     * listen。占用时**不自动换**——自动换会让 base URL 又变，正是要避免的事——
     * 改为在这里显示原因，让用户自己挑一个新端口。
     */
    function PortCard({ state, t, onSave }) {
      const listener = state?.listener ?? {}
      const [value, setValue] = useState(String(listener.port ?? ''))
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [saved, setSaved] = useState(false)

      useEffect(() => {
        if (busy || saved) return
        setValue(String(listener.port ?? ''))
      }, [listener.port])

      const commit = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onSave(value)
          setSaved(true)
          setTimeout(() => setSaved(false), 4000)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      const busyNow = listener.listening !== true

      return h('div', { className: 'wbg-card wbg-card-soft' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.port),
          h('span', { className: 'wbg-spacer' }),
          h('span', { className: 'wbg-caption' }, t.portHint),
        ),

        h('div', { className: 'wbg-field' },
          h('span', null, t.portCurrent),
          h('span', { className: 'wbg-mono' },
            String(listener.port ?? '?'),
            h('span', {
              className: busyNow ? 'wbg-badge wbg-badge-warn' : 'wbg-badge wbg-badge-ok',
              style: { marginLeft: 8 },
            }, busyNow ? t.portNotListening : t.portListening),
          ),
        ),

        /* 端口被占用时的提示：说清原因 + 让人自己换。 */
        busyNow ? h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('div', { className: 'wbg-alert-body' },
            h('div', null, t.portBusy),
            h('p', { className: 'wbg-caption', style: { margin: '2px 0 0' } }, listener.error ?? ''),
            h('p', { className: 'wbg-caption', style: { margin: '2px 0 0' } }, t.portBusyHint),
          ),
        ) : null,

        h('div', { className: 'wbg-field' },
          h('span', null, t.portRange),
          h('input', {
            className: 'wbg-input',
            value,
            inputMode: 'numeric',
            placeholder: t.portPlaceholder,
            'aria-label': t.port,
            onChange: (event) => setValue(event.target.value),
          }),
        ),

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),

        h('div', { className: 'wbg-row' },
          saved ? h('span', { className: 'wbg-caption' }, t.portSaved) : null,
          h('span', { className: 'wbg-spacer' }),
          h('button', {
            type: 'button',
            className: 'wbg-btn wbg-btn-primary',
            onClick: commit,
            disabled: busy,
          }, t.portSave),
        ),
      )
    }

    /* ── 局域网分享 ─────────────────────────────────────────────────── */

    /**
     * 局域网访问卡片。
     *
     * 这个开关扩大的是**网络可达范围**，所以界面上把代价写清楚：仍然要 API key，
     * 设置页仍然只接受本机请求。另外直接把「其他设备该填什么地址」算出来给出，
     * 而不是让用户自己去 ipconfig 里翻。
     */
    function LanCard({ state, t, onToggle }) {
      const lan = state?.lan ?? {}
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [saved, setSaved] = useState(false)

      const enabled = lan.enabled === true
      const addresses = Array.isArray(lan.addresses) ? lan.addresses : []
      const endpoints = Array.isArray(lan.endpoints) ? lan.endpoints : []

      const flip = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onToggle(!enabled)
          setSaved(true)
          setTimeout(() => setSaved(false), 4000)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'wbg-card wbg-card-soft' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.lan),
          h('span', {
            className: enabled ? 'wbg-badge wbg-badge-ok' : 'wbg-badge',
          }, enabled ? t.lanOn : t.lanOff),
          h('span', { className: 'wbg-spacer' }),
          h('button', {
            type: 'button',
            className: enabled ? 'wbg-btn' : 'wbg-btn wbg-btn-primary',
            onClick: flip,
            disabled: busy,
          }, enabled ? t.lanDisable : t.lanEnable),
        ),

        h('p', { className: 'wbg-hint' }, t.lanHint),
        h('p', { className: 'wbg-warn' }, t.lanWarn),

        /* 开着但没有地址：要么没联网，要么全是不该用的保留段。 */
        enabled && addresses.length === 0
          ? h('div', { className: 'wbg-alert wbg-alert-warn' },
            h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
            h('span', { className: 'wbg-alert-body' }, t.lanNoAddress))
          : null,

        enabled && addresses.length > 0
          ? h('div', { className: 'wbg-field' },
            h('span', null, t.lanAddresses),
            h('div', { className: 'wbg-chips' },
              addresses.map((address) => h('span', { key: address, className: 'wbg-chip wbg-mono' }, address)),
            ),
            addresses.length > 1 ? h('p', { className: 'wbg-caption' }, t.lanChoose) : null,
          )
          : null,

        /* 别的设备直接能抄的地址。 */
        enabled && endpoints.length > 0
          ? h('div', { className: 'wbg-field' },
            h('span', null, t.lanEndpoints),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              endpoints.map((endpoint) => h(EndpointRow, { key: endpoint.id, entry: endpoint, t })),
            ),
            h('p', { className: 'wbg-caption' }, t.lanKeyHint),
          )
          : null,

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),

        saved ? h('p', { className: 'wbg-caption' }, t.lanChanged) : null,
      )
    }

    /* ── 网页来源校验 ───────────────────────────────────────────────── */

    /**
     * Origin 策略卡片。
     *
     * 为什么给三档而不是一个开关：「另一台设备上的网页算不算自己人」没有唯一答案。
     * 只放行本机最安全但局域网网页用不了；全放行最方便但公共 WiFi 里别人的机器
     * 也能调。让用户按自己的网络环境选，比替他决定更好。
     */
    function OriginCard({ state, t, onSave }) {
      const origin = state?.origin ?? {}
      const choices = Array.isArray(origin.choices) ? origin.choices : []
      const [pick, setPick] = useState(origin.policy ?? 'loopback')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [saved, setSaved] = useState(false)

      useEffect(() => {
        if (busy || saved) return
        setPick(origin.policy ?? 'loopback')
      }, [origin.policy])

      const commit = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onSave(pick)
          setSaved(true)
          setTimeout(() => setSaved(false), 4000)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'wbg-card wbg-card-soft' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.origin),
          pick === 'lan' ? h('span', { className: 'wbg-badge wbg-badge-warn' }, t.originUnsafe) : null,
          h('span', { className: 'wbg-spacer' }),
        ),
        h('p', { className: 'wbg-hint' }, t.originHint),

        h('div', { className: 'wbg-picker', style: { marginTop: 8 } },
          choices.map((choice) => h('label', {
            key: choice.id,
            className: 'wbg-opt',
            style: { cursor: 'pointer' },
          },
            h('input', {
              type: 'radio',
              name: 'wbg-origin-policy',
              checked: pick === choice.id,
              onChange: () => setPick(choice.id),
            }),
            h('span', { className: 'wbg-opt-label' }, choice.label),
            h('span', { className: 'wbg-opt-meta' }, choice.detail),
          )),
        ),

        h('p', { className: 'wbg-caption' }, t.originNoOrigin),

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),

        h('div', { className: 'wbg-row' },
          saved ? h('span', { className: 'wbg-caption' }, t.originSaved) : null,
          h('span', { className: 'wbg-spacer' }),
          h('button', {
            type: 'button',
            className: 'wbg-btn wbg-btn-primary',
            onClick: commit,
            disabled: busy,
          }, t.originSave),
        ),
      )
    }

    /* ── 共享给其他设备 ─────────────────────────────────────────────── */

    /**
     * 配对批准卡片。
     *
     * 这一屏是「谁可以拿走我的模型额度」的唯一决策点，所以它把三件事摆明：
     * 谁在申请、要分享哪些模型、会新建一把专用 key。
     */
    function PairingCard({ state, t, onApprove, onDeny, onSaveShareName, onRevoke, onRefresh }) {
      const pairing = state?.pairing ?? {}
      const pending = Array.isArray(pairing.pending) ? pairing.pending : []
      const shares = Array.isArray(state?.shares) ? state.shares : []
      const [refreshing, setRefreshing] = useState(false)

      /*
       * 手动刷新待批准列表。
       *
       * 之前只能靠「切到别的界面再切回来」—— 因为整页只在挂载时读一次（后来
       * 加了定时刷新，但最长要等 30 秒）。对方点了申请，这边却看不到，很容易
       * 以为申请没发出去。
       */
      const refresh = async () => {
        setRefreshing(true)
        try {
          await onRefresh()
        } finally {
          setRefreshing(false)
        }
      }
      const keys = Array.isArray(state?.keys) ? state.keys : []

      /* 正在批准哪一个（展开模型勾选）。 */
      const [openNonce, setOpenNonce] = useState(undefined)
      const [keyId, setKeyId] = useState('')
      const [picked, setPicked] = useState([])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [done, setDone] = useState(undefined)
      const [shareName, setShareName] = useState(pairing.shareName ?? '')
      /* 正在撤销哪一个分享（要二次确认：它会连带删掉那把 key）。 */
      const [revoking, setRevoking] = useState(undefined)

      useEffect(() => {
        if (busy) return
        setShareName(pairing.shareName ?? '')
      }, [pairing.shareName])

      /* 打开批准面板时，默认选第一把有模型的 key。 */
      const open = (nonce) => {
        setOpenNonce(nonce)
        setError(undefined)
        setDone(undefined)
        const first = keys.find((entry) => (entry.catalog ?? []).length > 0) ?? keys[0]
        setKeyId(first?.id ?? '')
        setPicked([])
      }

      const currentKey = keys.find((entry) => entry.id === keyId)
      const available = Array.isArray(currentKey?.catalog) ? currentKey.catalog : []

      const toggle = (name) => {
        setPicked((prev) => prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name])
      }

      const approve = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onApprove(openNonce, keyId, picked)
          setDone(openNonce)
          setOpenNonce(undefined)
          setPicked([])
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      /*
       * 撤销分享。
       *
       * 两步：先点「撤销分享」展开确认（因为会连带删掉那把 key），再点确认才真删。
       * 不做二次确认的话，一次误点就把别人正在用的访问断了。
       */
      const revoke = async (keyId2) => {
        setBusy(true)
        setError(undefined)
        try {
          await onRevoke(keyId2)
          setRevoking(undefined)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'wbg-card wbg-card-soft' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.pairing),
          pairing.available === true
            ? h('span', { className: 'wbg-badge wbg-badge-ok' }, t.lanOn)
            : h('span', { className: 'wbg-badge' }, t.pairingOff),
          h('span', { className: 'wbg-spacer' }),
          h('span', { className: 'wbg-caption' }, `${t.pairingDiscovery} udp:${pairing.discoveryPort ?? 8791}`),
          /* 待批准列表的手动刷新：对方刚发申请时不必等自动轮询。 */
          h('button', {
            type: 'button',
            className: 'wbg-btn wbg-btn-sm',
            onClick: refresh,
            disabled: refreshing,
            style: { marginLeft: 8 },
          }, refreshing ? t.pairingRefreshing : t.pairingRefresh),
        ),
        h('p', { className: 'wbg-hint' }, t.pairingHint),

        /* 没开局域网：这个功能整体不可用，说明原因而不是让人干等。 */
        pairing.available !== true
          ? h('p', { className: 'wbg-warn' }, t.pairingOff)
          : null,

        pairing.available === true && pending.length === 0
          ? h('p', { className: 'wbg-caption' }, `${t.pairingNone} —— ${t.pairingNoneHint}`)
          : null,

        /* 待批准列表。 */
        pairing.available === true
          ? pending.map((entry) => h('div', {
            key: entry.nonce,
            className: 'wbg-field',
            style: { borderTop: '1px solid var(--dsw-alias-border-l1, #eee)', paddingTop: 10 },
          },
            h('div', { className: 'wbg-row' },
              h('span', null, `${t.pairingFrom}「${entry.deviceName || t.unknownDevice}」`),
              /* 地址是我们从 socket 看到的，设备名可能是空的 —— 它才是可靠标识。 */
              entry.address === undefined || entry.address === ''
                ? null
                : h('span', { className: 'wbg-caption wbg-mono' }, entry.address),
              h('span', { className: 'wbg-spacer' }),
              h('span', { className: 'wbg-caption' },
                `${t.pairingExpires} ${new Date(entry.expiresAt).toLocaleTimeString()}`),
            ),

            /* 已批准过的只显示状态。 */
            entry.status === 'approved' || done === entry.nonce
              ? h('p', { className: 'wbg-caption' }, t.pairingDone)
              : openNonce === entry.nonce
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
                  h('label', { className: 'wbg-caption' }, t.pairingPickKey),
                  h('select', {
                    className: 'wbg-input',
                    value: keyId,
                    onChange: (event) => { setKeyId(event.target.value); setPicked([]) },
                  }, keys.map((entry2) => h('option', { key: entry2.id, value: entry2.id },
                    `${entry2.label || entry2.id} (${(entry2.catalog ?? []).length})`))),

                  available.length === 0
                    ? h('p', { className: 'wbg-warn' }, t.noneSelected)
                    : h('div', { className: 'wbg-picker', style: { maxHeight: 200 } },
                      available.map((model) => h('label', { key: model.name, className: 'wbg-opt' },
                        h('input', {
                          type: 'checkbox',
                          checked: picked.includes(model.name),
                          onChange: () => toggle(model.name),
                        }),
                        h('span', { className: 'wbg-opt-label' }, model.name),
                      ))),

                  h('p', { className: 'wbg-caption' }, t.pairingNewKeyNote),
                  h('p', { className: 'wbg-caption' }, picked.length === 0 ? t.clearAll : `${picked.length}`),

                  h('div', { className: 'wbg-row' },
                    h('button', {
                      type: 'button',
                      className: 'wbg-btn',
                      onClick: () => { setOpenNonce(undefined); setPicked([]) },
                      disabled: busy,
                    }, t.pairingCancel),
                    h('span', { className: 'wbg-spacer' }),
                    h('button', {
                      type: 'button',
                      className: 'wbg-btn wbg-btn-primary',
                      onClick: approve,
                      /* 一个都不勾 = 分享这把 key 的全部模型，与后端一致。 */
                      disabled: busy,
                    }, t.pairingShare),
                  ),
                )
                : h('div', { className: 'wbg-row' },
                  h('button', {
                    type: 'button',
                    className: 'wbg-btn',
                    onClick: () => onDeny(entry.nonce),
                    disabled: busy,
                  }, t.pairingDeny),
                  h('span', { className: 'wbg-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'wbg-btn wbg-btn-primary',
                    onClick: () => open(entry.nonce),
                    disabled: busy,
                  }, t.pairingApprove),
                ),
          ))
          : null,

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),

        /* 已分享出去的凭据：能看到给了谁，并且能撤销。 */
        h('div', { className: 'wbg-field', style: { marginTop: 12 } },
          h('span', null, t.shares),
          shares.length === 0
            ? h('p', { className: 'wbg-caption' }, t.sharesEmpty)
            : h('div', null, shares.map((share) => h('div', {
              key: share.keyId,
              style: { borderTop: '1px solid var(--dsw-alias-border-l1, #eee)', paddingTop: 8, marginTop: 8 },
            },
              h('div', { className: 'wbg-row' },
                h('span', null, share.deviceName === '' ? t.unknownDevice : share.deviceName),
                h('span', { className: 'wbg-caption wbg-mono' }, share.address),
                h('span', { className: 'wbg-spacer' }),
                h('span', { className: 'wbg-caption' },
                  `${t.shareWhen} ${new Date(share.sharedAt).toLocaleString()}`),
              ),
              h('div', { className: 'wbg-chips', style: { marginTop: 4 } },
                (share.models ?? []).map((name) => h('span', { key: name, className: 'wbg-chip wbg-mono' }, name)),
              ),

              revoking === share.keyId
                ? h('div', { className: 'wbg-row', style: { marginTop: 6 } },
                  h('span', { className: 'wbg-caption' }, t.shareKeyNote),
                  h('span', { className: 'wbg-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'wbg-btn wbg-btn-sm',
                    onClick: () => setRevoking(undefined),
                    disabled: busy,
                  }, t.pairingCancel),
                  h('button', {
                    type: 'button',
                    className: 'wbg-btn wbg-btn-sm wbg-btn-danger',
                    onClick: () => revoke(share.keyId),
                    disabled: busy,
                  }, busy ? t.shareRevoking : t.shareRevoke),
                )
                : h('div', { className: 'wbg-row', style: { marginTop: 6 } },
                  h('span', { className: 'wbg-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'wbg-btn wbg-btn-sm',
                    onClick: () => setRevoking(share.keyId),
                    disabled: busy,
                  }, t.shareRevoke),
                ),
            ))),
        ),

        /* 本机名称：对方在发现列表里靠它认出该连哪台。 */
        pairing.available === true
          ? h('div', { className: 'wbg-field', style: { marginTop: 10 } },
            h('span', null, t.pairingShareName),
            h('div', { className: 'wbg-row' },
              h('input', {
                className: 'wbg-input wbg-grow',
                value: shareName,
                placeholder: t.pairingShareNameHint,
                onChange: (event) => setShareName(event.target.value),
              }),
              h('button', {
                type: 'button',
                className: 'wbg-btn',
                onClick: () => onSaveShareName(shareName),
                disabled: busy,
              }, t.pairingSaveName),
            ),
            h('p', { className: 'wbg-caption' }, t.pairingShareNameHint),
          )
          : null,
      )
    }

    /* ── 运行模式 ───────────────────────────────────────────────────── */

    /**
     * 模式切换卡片。
     *
     * 放在最上面，因为选了它才知道下面该显示哪一套配置 —— 两种角色的配置项
     * 完全不重叠，混在一起只会让人不知道该填哪个。
     */
    function ModeCard({ state, t, onSwitch }) {
      const mode = state?.mode === 'client' ? 'client' : 'upstream'
      const choices = Array.isArray(state?.modeChoices) ? state.modeChoices : []
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)

      const pick = async (next) => {
        if (next === mode) return
        setBusy(true)
        setError(undefined)
        try {
          await onSwitch(next)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'wbg-card' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.mode),
          h('span', { className: 'wbg-spacer' }),
          busy ? h('span', { className: 'wbg-caption' }, t.modeSwitching) : null,
        ),
        h('p', { className: 'wbg-hint' }, t.modeHint),

        h('div', { className: 'wbg-picker', style: { marginTop: 8 } },
          choices.map((choice) => h('label', {
            key: choice.id,
            className: 'wbg-opt',
            style: { cursor: busy ? 'default' : 'pointer' },
          },
            h('input', {
              type: 'radio',
              name: 'wbg-mode',
              checked: mode === choice.id,
              disabled: busy,
              onChange: () => pick(choice.id),
            }),
            h('span', { className: 'wbg-opt-label' }, choice.label),
            h('span', { className: 'wbg-opt-meta' }, choice.detail),
          )),
        ),

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),
      )
    }

    /* ── 接入其他设备（client 模式）──────────────────────────────────── */

    /**
     * 接收方界面：找网关 → 申请 → 领取 → 管理。
     *
     * 这里**没有**任何对外分享的控件 —— client 模式下本机不监听、不发现、不接受
     * 配对请求，那些配置项连同界面一起消失（见 src/routes.js 的 upstreamMode）。
     */
    function PeersCard({ state, t, onScan, onRequest, onClaim, onRemove, onRefresh, onDiagnose, onReset }) {
      const peers = Array.isArray(state?.peers) ? state.peers : []
      const pending = state?.pendingPairing

      const [found, setFound] = useState([])
      const [scanning, setScanning] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [note, setNote] = useState(undefined)
      const [scanned, setScanned] = useState(false)
      const [manual, setManual] = useState('')
      const [diag, setDiag] = useState(undefined)

      const scan = async () => {
        setScanning(true)
        setError(undefined)
        setNote(undefined)
        try {
          const result = await onScan()
          setFound(Array.isArray(result) ? result : [])
          setScanned(true)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setScanning(false)
        }
      }

      const diagnose = async () => {
        setScanning(true)
        setError(undefined)
        try {
          /* 把手填的地址一起送去 —— 它能顺带测 TCP，指出「广播被拦但地址通」。 */
          setDiag(await onDiagnose(manual.trim()))
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setScanning(false)
        }
      }

      /*
       * 提交申请。
       *
       * `targetName` 是**对方**的名字（扫描结果里的），只用于给接入记录起名。
       * 自己的设备名由后端用 hostname 决定，不走这里 —— 那是给对方批准时看的，
       * 两者混用会让分享方看到自己的机器名（曾经就是这样出现了「共享给 windows」）。
       */
      const request = async (baseUrl, targetName) => {
        setBusy(true)
        setError(undefined)
        setNote(undefined)
        try {
          await onRequest(baseUrl, targetName)
          /*
           * **清掉扫描结果，并且把 `scanned` 一起复位。**
           *
           * 只清 `found` 不够：`scanned` 还是 true 时，「没找到」那段提示的条件
           * （`scanned && found.length === 0 && pending === undefined`）会短暂成立
           * —— 申请成功后、`pending` 从服务器刷新回来之前，界面会闪一下
           * 「没找到网关」。用户刚成功申请，看到这句话只会以为失败了。
           *
           * 复位 `scanned` 后，那段提示只有「真的扫过一次且确实为空」才出现。
           */
          setFound([])
          setScanned(false)
          setDiag(undefined)
          setNote(`${t.peersWaitingHint}`)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      const claim = async () => {
        setBusy(true)
        setError(undefined)
        try {
          await onClaim()
          setNote(undefined)
        } catch (caught) {
          /* 202 是「还没批」，onClaim 会把它当成正常中间态，不会到这里。 */
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'wbg-card wbg-card-soft' },
        h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.peers),
          h('span', { className: 'wbg-spacer' }),
          h('button', {
            type: 'button',
            className: 'wbg-btn wbg-btn-primary',
            onClick: scan,
            disabled: scanning || busy,
          }, scanning ? t.peersScanning : t.peersScan),
        ),
        h('p', { className: 'wbg-hint' }, t.peersHint),

        /* 等待批准中：这是最容易卡住的一步，单独给一条提示。 */
        pending === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-warn' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '…'),
          h('div', { className: 'wbg-alert-body' },
            h('div', null, `${t.peersWaiting}（${pending.baseUrl}）`),
            h('p', { className: 'wbg-caption', style: { margin: '2px 0 6px' } }, t.peersWaitingHint),
            h('button', {
              type: 'button',
              className: 'wbg-btn wbg-btn-primary wbg-btn-sm',
              onClick: claim,
              disabled: busy,
            }, busy ? t.peersClaiming : t.peersClaim),
            /*
             * 「重新申请」：申请过期或已被领过时，用户不该只能看着一条报错。
             * 清掉本机的等待态，回到可以重新申请的界面。
             */
            h('button', {
              type: 'button',
              className: 'wbg-btn wbg-btn-sm',
              onClick: async () => { await onReset(); setNote(undefined); setError(undefined) },
              disabled: busy,
              style: { marginLeft: 6 },
            }, t.peersRetry),
          ),
        ),

        /* 扫描结果。 */
        found.length === 0 ? null : h('div', { className: 'wbg-field' },
          h('span', null, t.peersFound),
          found.map((entry) => h('div', { key: entry.baseUrl, className: 'wbg-row', style: { padding: '6px 0' } },
            h('span', { className: 'wbg-mono' }, entry.name === '' ? entry.baseUrl : `${entry.name} (${entry.baseUrl})`),
            h('span', { className: 'wbg-spacer' }),
            h('button', {
              type: 'button',
              className: 'wbg-btn wbg-btn-sm',
              /*
               * 传**对方**的名字作为 `targetName`（用来给接入记录起名），
               * `deviceName` 留空让后端用本机 hostname —— 那个才是给对方看的
               * 「谁在申请」。两者混用会让分享方看到自己的机器名。
               */
              onClick: () => request(entry.baseUrl, entry.name),
              disabled: busy,
            }, t.peersRequest),
          )),
        ),

        scanned && found.length === 0 && pending === undefined
          ? h('div', { className: 'wbg-alert wbg-alert-warn' },
            h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
            h('div', { className: 'wbg-alert-body' },
              h('div', null, t.peersNone),
              h('button', {
                type: 'button',
                className: 'wbg-btn wbg-btn-sm',
                onClick: diagnose,
                disabled: scanning,
                style: { marginTop: 6 },
              }, scanning ? t.peersDiagnosing : t.peersDiagnose),
            ))
          : null,

        /* 诊断结果：逐条结论，只把需要处理的那一项标出来。 */
        diag === undefined ? null : h('div', { className: 'wbg-field' },
          h('span', null, t.peersChecks),
          (diag.checks ?? []).map((item) => h('div', {
            key: item.id,
            className: 'wbg-row',
            style: { padding: '4px 0', alignItems: 'flex-start' },
          },
            h('span', { className: item.ok ? 'wbg-badge wbg-badge-ok' : 'wbg-badge wbg-badge-warn' },
              item.ok ? '✓' : '!'),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('span', null, item.label),
              h('span', { className: 'wbg-caption' }, item.detail)),
          )),
          h('p', { className: 'wbg-caption', style: { marginTop: 6 } }, `${t.localAddresses}: ${(diag.localAddresses ?? []).join(', ') || '—'}`),
          (diag.hints ?? []).length === 0 ? null : h('div', { style: { marginTop: 6 } },
            (diag.hints ?? []).map((hint, index) => h('p', { key: `hint-${index}`, className: 'wbg-caption' }, `· ${hint}`))),
        ),

        /* 手动填地址：广播被拦时唯一的出路。 */
        h('div', { className: 'wbg-field', style: { marginTop: 10 } },
          h('span', null, t.peersManual),
          h('div', { className: 'wbg-row' },
            h('input', {
              className: 'wbg-input wbg-grow',
              value: manual,
              placeholder: t.peersManualPlaceholder,
              'aria-label': t.peersManual,
              onChange: (event) => setManual(event.target.value),
            }),
            h('button', {
              type: 'button',
              className: 'wbg-btn',
              onClick: () => request(manual, ''),
              disabled: busy || manual.trim() === '',
            }, t.peersRequest),
          ),
          h('p', { className: 'wbg-caption' }, t.peersManualHint),
        ),

        /* 已接入的网关。 */
        peers.length === 0
          ? h('div', { style: { marginTop: 10 } },
            h('p', { className: 'wbg-caption' }, `${t.peersEmpty} —— ${t.peersEmptyHint}`))
          : h('div', { className: 'wbg-field', style: { marginTop: 10 } },
            peers.map((peer) => h('div', {
              key: peer.id,
              style: { borderTop: '1px solid var(--dsw-alias-border-l1, #eee)', paddingTop: 8, marginTop: 8 },
            },
              h('div', { className: 'wbg-row' },
                h('span', null, peer.label === '' ? peer.baseUrl : peer.label),
                h('span', { className: 'wbg-badge wbg-badge-ok' }, t.peersConnected),
                h('span', { className: 'wbg-spacer' }),
                h('span', { className: 'wbg-caption' }, `${(peer.models ?? []).length} ${t.peersModels}`),
              ),
              h('div', { className: 'wbg-caption', style: { wordBreak: 'break-all' } }, peer.baseUrl),
              h('div', { className: 'wbg-chips', style: { marginTop: 4 } },
                (peer.models ?? []).map((model) => h('span', { key: model.id, className: 'wbg-chip wbg-mono' }, model.id)),
              ),
              h('div', { className: 'wbg-row', style: { marginTop: 6 } },
                h('button', {
                  type: 'button',
                  className: 'wbg-btn wbg-btn-sm',
                  onClick: () => onRefresh(peer.id),
                  disabled: busy,
                }, t.peersRefresh),
                h('span', { className: 'wbg-spacer' }),
                h('button', {
                  type: 'button',
                  className: 'wbg-btn wbg-btn-sm',
                  onClick: () => onRemove(peer.id),
                  disabled: busy,
                }, t.peersRemove),
              ),
            )),
            h('p', { className: 'wbg-caption', style: { marginTop: 8 } }, t.peersLocalOnly),
          ),

        note === undefined ? null : h('p', { className: 'wbg-caption' }, note),

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('span', { className: 'wbg-alert-body' }, error)),
      )
    }

    /* ── 页面 ───────────────────────────────────────────────────────── */

    function GatewaySection() {
      const [state, setState] = useState(undefined)
      const [error, setError] = useState(undefined)
      const [busy, setBusy] = useState(false)
      const [created, setCreated] = useState(undefined)
      const t = texts()

      const reload = useCallback(async () => {
        try {
          setState(await adminGet('/state'))
          setError(undefined)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        }
      }, [])

      /*
       * 打开时读一次，之后**定时重读**。
       *
       * 为什么必须定时：账号的可用性来自上游的池状态文件，冷却到期后那个账号就
       * 该回到可勾选列表。只在挂载时读一次的话，用户开着设置页也要手动刷新才看
       * 得到它回来 —— 而「恢复后自动同步」正是用户的明确要求。
       *
       * 两个间隔：
       *
       *   - 10 秒 —— 有待批准的配对请求时。对方点了「申请接入」就在等，30 秒
       *     才出现会让人以为申请没发出去。
       *   - 30 秒 —— 平时。这个接口只读本地文件，不打上游，但没必要更密。
       *
       * 另有手动「刷新」按钮兜底，不必干等。
       */
      const IDLE_REFRESH_MS = 30000
      const PENDING_REFRESH_MS = 10000
      const hasPending = (state?.pairing?.pending?.length ?? 0) > 0

      useEffect(() => {
        void reload()
        const every = hasPending ? PENDING_REFRESH_MS : IDLE_REFRESH_MS
        const timer = setInterval(() => { void reload() }, every)
        return () => clearInterval(timer)
      }, [reload, hasPending])

      const addKey = useCallback(async () => {
        setBusy(true)
        setError(undefined)
        try {
          const body = await adminPost('/keys', { label: '', selections: [] })
          await reload()
          if (body?.created?.secret !== undefined) setCreated(body.created.secret)
        } catch (caught) {
          setError(String(caught.message ?? caught))
        } finally {
          setBusy(false)
        }
      }, [reload])

      const saveKey = useCallback(async (patch) => {
        await adminPost('/keys/update', patch)
        await reload()
      }, [reload])

      const deleteKey = useCallback(async (id) => {
        await adminPost('/keys/delete', { id })
        await reload()
      }, [reload])

      const rotateKey = useCallback(async (id) => {
        const body = await adminPost('/keys/rotate', { id })
        await reload()
        return body
      }, [reload])

      const revealKey = useCallback((id) => adminPost('/keys/reveal', { id }), [])

      /*
       * 保存配置目录。
       *
       * 它进的是**插件配置**（`cordis.patch.yml` 的那一行），不是 keys.json ——
       * 让 keys.json 描述「keys.json 自己在哪」是自相矛盾的。保存后宿主会重启
       * 这个插件，`apply` 读到的就是新值。
       */
      const saveDataDir = useCallback(async (dataDir) => {
        await adminPost('/config/data-dir', { dataDir })
        await reload()
      }, [reload])

      /*
       * 保存监听端口。
       *
       * 后端会把值校验成 1–65535 的整数再写进插件配置，然后插件重启、在新端口上
       * listen。占用与否只有重启后才知道，所以这里不等结果，让设置页下一次刷新
       * （每 30 秒，或用户手动刷新）去反映真实状态。
       */
      const savePort = useCallback(async (port) => {
        await adminPost('/config/port', { port: Number(port) })
        await reload()
      }, [reload])

      /*
       * 开关局域网访问。
       *
       * 传布尔值而不是 `!current`：后端只认真正的 `true`/`false`，避免一次
       * 类型意外把网关对着整个网段打开。
       */
      const saveAllowLan = useCallback(async (allowLan) => {
        await adminPost('/config/allow-lan', { allowLan: allowLan === true })
        await reload()
      }, [reload])

      /* 保存浏览器来源校验策略（loopback / self / lan）。 */
      const saveOriginPolicy = useCallback(async (policy) => {
        await adminPost('/config/origin-policy', { policy })
        await reload()
      }, [reload])

      /* 批准配对：会新建一把专用 key 并把地址+模型交给对方。 */
      const approvePairing = useCallback(async (nonce, keyId, models) => {
        await adminPost('/pair/approve', { nonce, keyId, models })
        await reload()
      }, [reload])

      const denyPairing = useCallback(async (nonce) => {
        await adminPost('/pair/deny', { nonce })
        await reload()
      }, [reload])

      const saveShareName = useCallback(async (shareName) => {
        await adminPost('/config/share-name', { shareName })
        await reload()
      }, [reload])

      /*
       * 撤销一次分享。
       *
       * 后端会**连带删掉那把专用 key** —— 它存在的唯一目的就是给那台设备用，
       * 留着等于留一把没人管的凭据。
       */
      const revokeShare = useCallback(async (keyId) => {
        await adminPost('/share/revoke', { keyId })
        await reload()
      }, [reload])

      /* ── 模式切换与接收方动作 ─────────────────────────────────────── */

      const switchMode = useCallback(async (mode) => {
        await adminPost('/config/mode', { mode })
        await reload()
      }, [reload])

      const scanPeers = useCallback(async () => {
        const body = await adminPost('/peers/scan', {})
        return body?.peers ?? []
      }, [])

      const diagnosePeers = useCallback(async (baseUrl) => adminPost('/peers/diagnose', { baseUrl: baseUrl ?? '' }), [])

      /**
       * 申请接入。
       *
       * `targetName` 是**对方**的名字（扫描结果里那个），只用来给接入记录起名
       * 「接入自 xxx」。它和 `deviceName`（自己的名字，给对方批准时看）是两回事，
       * 不能混 —— 混了就会出现「共享给 windows」这种对不上号的标签。
       */
      const requestPeer = useCallback(async (baseUrl, targetName) => {
        await adminPost('/peers/request', { baseUrl, targetName })
        await reload()
      }, [reload])

      /**
       * 领取被批准的结果。
       *
       * 返回后端给的 body，调用方据此判断是「领到了」还是「还在等」——
       * 自动轮询那段需要这个信息来决定是否停下。
       */
      const claimPeer = useCallback(async () => {
        const body = await adminPost('/peers/claim', {})
        /*
         * 202 = 那台机器上还没人批准。这不是错误，刷新一下就还在等待态；
         * 抛出去会让界面显示一条红色错误，反而误导。
         */
        await reload()
        return body
      }, [reload])

      /*
       * **等待批准时自动轮询领取。**
       *
       * 之前必须手动点「我已获得批准」—— 对方在另一台机器上点了批准，这边毫无
       * 感知，用户只能反复点按或切界面。而现在对方批了就该自动接上。
       *
       * 只在 `pendingPairing` 存在时跑：没有在等的时候不该空转。间隔 3 秒比
       * 其他轮询更密 —— 批准是个明确的「现在就能用」时刻，让人等十几秒不合理。
       *
       * 领取失败（过期/被撤销）时后端会清掉 pending，下一轮 effect 自然停下，
       * 界面回到可重新申请的状态，不会一直重试。
       */
      const CLAIM_POLL_MS = 3000
      const waitingNonce = state?.pendingPairing?.nonce

      useEffect(() => {
        if (waitingNonce === undefined || waitingNonce === '') return undefined
        let stopped = false
        const tick = async () => {
          if (stopped) return
          try {
            const body = await claimPeer()
            /* 领到了：reload 已经跑过，effect 会因为 pending 消失而卸载。 */
            if (body?.ok === true) stopped = true
          } catch {
            /* 领取失败由后端清 pending，下一轮 effect 会自己停。 */
          }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, CLAIM_POLL_MS)
        return () => { stopped = true; clearInterval(timer) }
      }, [waitingNonce, claimPeer])

      /*
       * 放弃当前这次等待，重新开始。
       *
       * 用于「申请已失效」的情形：过了 5 分钟、或被本机取消过。重开之后用户
       * 会回到「找网关 / 填地址」那一步，而不是卡在一句报错上。
       */
      const resetPairing = useCallback(async () => {
        await adminPost('/peers/reset', {})
        await reload()
      }, [reload])

      const removePeer = useCallback(async (id) => {
        await adminPost('/peers/remove', { id })
        await reload()
      }, [reload])

      const refreshPeer = useCallback(async (id) => {
        await adminPost('/peers/refresh', { id })
        await reload()
      }, [reload])

      /*
       * **定期检查已接入的网关是否还有效。**
       *
       * 分享方撤销分享后，那边删掉了 key，这边下一次请求会拿到 401。只在用户
       * 手动点「刷新模型」时才检查的话，已撤销的条目会一直挂在列表里、点了就
       * 失败。这里在 client 模式下定时校验，撤销后最多一个周期就同步消失。
       *
       * 30 秒：这不是一个「等结果」的场景，用户不会盯着它，频率低一些即可。
       * 只在 client 模式且有 peers 时跑，其他情况不空转。
       */
      const VERIFY_PEERS_MS = 30000
      const isClientMode = state?.mode === 'client'
      const peerCount = state?.peers?.length ?? 0

      useEffect(() => {
        if (!isClientMode || peerCount === 0) return undefined
        const tick = async () => {
          try {
            const body = await adminPost('/peers/verify', {})
            if ((body?.removed?.length ?? 0) > 0) await reload()
          } catch {
            /* 校验失败（对方暂时连不上）不该影响界面。 */
          }
        }
        const timer = setInterval(() => { void tick() }, VERIFY_PEERS_MS)
        return () => clearInterval(timer)
      }, [isClientMode, peerCount, reload])

      /*
       * 当前是哪种角色。整套配置项按它切换（见下面的渲染）。
       *
       * 用 `=== 'client'` 而不是 `!== 'upstream'`：将来若加了第三种模式，未知值
       * 会落到「上游」这一侧 —— 那是功能更全的一侧，多显示比少显示安全。
       */
      const isClient = state?.mode === 'client'

      if (state === undefined) {
        return h('div', { className: 'wbg' },
          h('style', null, CSS),
          error === undefined
            ? h('p', { className: 'wbg-hint' }, t.loading)
            : h('div', { className: 'wbg-alert wbg-alert-error' },
              h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
              h('div', { className: 'wbg-alert-body' },
                h('strong', null, `${t.errorTitle}: `), error)))
      }

      const endpoints = state.endpoints ?? []
      const curlExample = [
        `curl ${endpoints[0]?.requestUrl ?? `${state.baseUrl}/v1/chat/completions`} \\`,
        '  -H "Authorization: Bearer <key secret>" \\',
        '  -H "Content-Type: application/json" \\',
        `  -d '{"model":"<model from the list>","messages":[{"role":"user","content":"hi"}]}'`,
      ].join('\n')

      return h('div', { className: 'wbg' },
        h('style', null, CSS),

        h('div', { className: 'wbg-head' },
          h('h2', { className: 'wbg-h1' }, t.title),
          h('p', { className: 'wbg-sub' }, t.subtitle),
        ),

        /*
         * **模式选择永远第一。**
         *
         * 它决定下面显示哪一整套配置，所以必须排在所有内容之前 —— 用户要先是
         * 发送方还是接收方，才知道接下来该看什么。之前它排在接口地址和 API key
         * 之后，选了「接入其他设备」却发现上面还挂着一堆上游才有的东西。
         */
        h(ModeCard, { state, t, onSwitch: switchMode }),

        /*
         * ↓ 以下**只有上游模式**才有。
         *
         * 这几块在之前被漏在模式判断之外：接口地址、账号可用性、API key 列表、
         * curl 示例全部照旧显示，等于接收方看到一套自己用不上的配置。它们的共同
         * 点都是「我作为发送方怎么对外提供服务」，接收方一件也用不到。
         */
        isClient ? null : h('div', { className: 'wbg-card' },
          h('div', { className: 'wbg-row' },
            h('strong', { className: 'wbg-sec-title' }, t.endpoints),
            h('span', { className: 'wbg-spacer' }),
            h('span', { className: 'wbg-caption' }, t.endpointsHint),
          ),
          h('div', null, endpoints.map((entry) => h(EndpointRow, { key: entry.id, entry, t }))),
          h('p', { className: 'wbg-caption', style: { marginTop: 2 } }, `${t.root}: ${state.baseUrl}`),
        ),

        /*
         * 上游账号状态提示。
         *
         * 用户明确要求「账号不可用时从可勾选列表移除，并与上游保持同步」，所以
         * 这里把「移除了几个、为什么、状态有多新」直接说出来 —— 否则用户只会
         * 发现某个账号凭空消失。
         */
        isClient || (state.unavailableAccounts?.length ?? 0) === 0 ? null : h('div', { className: 'wbg-alert wbg-alert-warn' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('div', { className: 'wbg-alert-body' },
            h('div', null, `${state.unavailableAccounts.length} ${t.unavailable}`),
            h('p', { className: 'wbg-caption', style: { margin: '2px 0 6px' } }, t.unavailableHint),
            h('div', { className: 'wbg-chips' },
              state.unavailableAccounts.map((account) => h('span', {
                key: `${account.region}:${account.id}`,
                className: 'wbg-chip',
                title: account.reason,
              },
                account.name === '' ? account.id.slice(0, 8) : account.name,
                h('span', { className: 'wbg-caption' }, account.region === 'global' ? t.regionGlobal : t.regionCn),
              )),
            ),
          ),
        ),

        /* API key 列表：只有发送方需要「发出去的凭据」。 */
        isClient ? null : h('div', { className: 'wbg-row' },
          h('strong', { className: 'wbg-sec-title' }, t.keys),
          h('span', { className: 'wbg-spacer' }),
          h('button', { type: 'button', className: 'wbg-btn wbg-btn-primary', onClick: addKey, disabled: busy }, t.addKey),
        ),

        error === undefined ? null : h('div', { className: 'wbg-alert wbg-alert-error' },
          h('span', { className: 'wbg-alert-icon', 'aria-hidden': true }, '!'),
          h('div', { className: 'wbg-alert-body' },
            h('strong', null, `${t.errorTitle}: `), error)),

        isClient ? null : h('div', { className: 'wbg-list' },
          state.keys.length === 0
            ? h('div', { className: 'wbg-card wbg-card-soft' }, h('p', { className: 'wbg-hint' }, t.noKeys))
            : state.keys.map((entry) => h(KeyCard, {
              key: entry.id,
              entry,
              state,
              t,
              onSave: saveKey,
              onDelete: deleteKey,
              onRotate: rotateKey,
              onReveal: revealKey,
            })),
        ),

        /* curl 示例：教人怎么**调用我**的网关，接收方用不到。 */
        isClient ? null : h('div', { className: 'wbg-card wbg-card-soft' },
          h('strong', { className: 'wbg-sec-title' }, t.guide),
          h('p', { className: 'wbg-hint' }, t.guideHint),
          h('pre', { className: 'wbg-code wbg-mono' }, curlExample),
        ),

        /*
         * **两套配置按模式整块切换，不混排。**
         *
         * upstream（发送方）：端口、局域网、配对批准、来源校验、存储位置。
         * client（接收方）  ：只有「接入其他设备的网关」和存储位置 —— 它不监听、
         *                     不发现、不接受配对请求，那些配置项对它没有意义，
         *                     显示出来只会让人以为要填。
         */
        isClient
          ? h(PeersCard, {
            state,
            t,
            onScan: scanPeers,
            onRequest: requestPeer,
            onClaim: claimPeer,
            onRemove: removePeer,
            onRefresh: refreshPeer,
            onDiagnose: diagnosePeers,
            onReset: resetPairing,
          })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
            h(PortCard, { state, t, onSave: savePort }),
            h(LanCard, { state, t, onToggle: saveAllowLan }),
            h(PairingCard, {
              state,
              t,
              onApprove: approvePairing,
              onDeny: denyPairing,
              onSaveShareName: saveShareName,
              onRevoke: revokeShare,
              onRefresh: reload,
            }),
            h(OriginCard, { state, t, onSave: saveOriginPolicy }),
          ),

        /* 存储位置两种模式都需要：它就是「配置写在哪」。 */
        h(StorageCard, { state, t, onSave: saveDataDir }),

        created === undefined ? null : h(SecretDialog, {
          secret: created,
          intro: t.created,
          t,
          onClose: () => setCreated(undefined),
        }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: NS,
          order: 36,
          label: () => texts().title,
        }, GatewaySection))
      },
    }
  },
})
