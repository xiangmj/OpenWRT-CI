'use strict';
'require view';
'require poll';
'require rpc';
'require ui';

var callConntrack = rpc.declare({
	object: 'luci',
	method: 'getConntrackList',
	expect: { result: [] }
});

var callHostHints = rpc.declare({
	object: 'luci-rpc',
	method: 'getHostHints',
	expect: { '': {} }
});

var callDHCPLeases = rpc.declare({
	object: 'luci-rpc',
	method: 'getDHCPLeases',
	expect: { dhcp_leases: [] }
});

var callRrdns = rpc.declare({
	object: 'network.rrdns',
	method: 'lookup',
	params: [ 'addrs', 'timeout', 'limit' ],
	expect: { '': {} }
});

function fmtBytes(b) {
	b = Number(b || 0);
	if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
	if (b >= 1048576) return (b / 1048576).toFixed(2) + ' MB';
	if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
	return b + ' B';
}

function fmtSpeed(bps) {
	bps = Number(bps || 0);
	if (bps <= 0) return '-';
	if (bps >= 1048576) return (bps / 1048576).toFixed(2) + ' MB/s';
	if (bps >= 1024) return (bps / 1024).toFixed(1) + ' KB/s';
	return Math.round(bps) + ' B/s';
}

function isLanIp(ip) {
	if (!ip) return false;
	return ip.indexOf('192.168.') === 0 || ip.indexOf('10.') === 0 || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function portLabel(p, proto) {
	var m = {
		'443': proto === 'udp' ? '443 (QUIC/视频)' : '443 (HTTPS)',
		'80': '80 (HTTP)',
		'53': '53 (DNS)',
		'22': '22 (SSH)',
		'8123': '8123 (HA)',
		'8090': '8090 (POS)',
		'5000': '5000 (群晖)',
		'5001': '5001 (群晖HTTPS)',
		'1935': '1935 (RTMP推流)',
		'3478': '3478 (STUN/P2P)'
	};
	return m[String(p)] || String(p || '-');
}

return view.extend({
	prevMap: {},
	prevTs: 0,
	selectedIp: '',
	sortBy: 'speed',
	filterText: '',
	rdnsCache: {},

	render: function() {
		var self = this;
		var wrap = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, '📊 局域网设备实时流量与异常连接监控'),
			E('div', { 'class': 'cbi-map-descr' }, '实时统计每台设备的当前网速、累计活跃流量、连接数及外网去向；连接数 ≥ 80 或实时速率 ≥ 2 MB/s 自动标红预警。'),
			E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0 12px;' }, [
				E('input', {
					'type': 'text',
					'class': 'cbi-input-text',
					'placeholder': '按设备名 / IP 筛选...',
					'style': 'width:220px;',
					'input': function(ev) { self.filterText = (ev.target.value || '').trim().toLowerCase(); }
				}),
				E('select', {
					'class': 'cbi-input-select',
					'change': function(ev) { self.sortBy = ev.target.value; }
				}, [
					E('option', { 'value': 'speed', 'selected': 'selected' }, '按实时总网速排序 (推荐)'),
					E('option', { 'value': 'bytes' }, '按活跃累计流量排序'),
					E('option', { 'value': 'conns' }, '按活跃连接数排序')
				]),
				E('span', { 'id': 'dtSummary', 'style': 'font-size:13px;color:#64748b;margin-left:auto;' }, '正在采样...')
			]),
			E('div', { 'class': 'cbi-section', 'style': 'overflow-x:auto;' }, [
				E('table', { 'class': 'table', 'id': 'dtDevTable' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, '设备名称 / IP'),
						E('th', { 'class': 'th right' }, '实时下载'),
						E('th', { 'class': 'th right' }, '实时上传'),
						E('th', { 'class': 'th right' }, '活跃累计流量'),
						E('th', { 'class': 'th right' }, '连接数'),
						E('th', { 'class': 'th' }, '状态 / 异常诊断'),
						E('th', { 'class': 'th' }, '明细')
					])
				])
			]),
			E('div', { 'id': 'dtDetailBox', 'class': 'cbi-section', 'style': 'display:none;margin-top:14px;overflow-x:auto;' })
		]);

		poll.add(L.bind(this.refreshData, this), 3);
		return wrap;
	},

	refreshData: function() {
		var self = this;
		return Promise.all([callConntrack(), callHostHints(), callDHCPLeases()]).then(function(res) {
			var conns = Array.isArray(res[0]) ? res[0] : [];
			var hints = res[1] || {};
			var leases = Array.isArray(res[2]) ? res[2] : [];
			var now = Date.now();
			var dtSec = self.prevTs > 0 ? Math.max(0.5, (now - self.prevTs) / 1000.0) : 0;

			// 建立 IP -> 设备名称映射（优先中文别名）
			var cnAlias = {
				'192.168.31.2': '仓库副路由 CR6606',
				'192.168.31.101': '客厅走廊监控',
				'192.168.31.102': '客厅门口监控',
				'192.168.31.103': '厨房监控',
				'192.168.31.104': '前院主监控',
				'192.168.31.106': '大门左监控',
				'192.168.31.107': '大门右监控',
				'192.168.31.108': '仓库 CW500 监控',
				'192.168.31.109': '仓库后门监控',
				'192.168.31.110': '后院 360 监控',
				'192.168.31.111': '前院 CK3 监控',
				'192.168.31.121': '小米门铃',
				'192.168.31.122': '小米空气净化器',
				'192.168.31.123': '小爱音箱',
				'192.168.31.124': '小米电饭煲',
				'192.168.31.137': '佳能 G3020 打印机',
				'192.168.31.151': 'Pixel 9 Pro XL',
				'192.168.31.153': '三星平板',
				'192.168.31.155': 'Pixel 6 Pro',
				'192.168.31.156': '联想平板',
				'192.168.31.159': '红米 Note3 红外遥控',
				'192.168.31.201': 'PVE 宿主机 (5070)',
				'192.168.31.211': '群晖 NAS (DS718+)',
				'192.168.31.212': '小主机容器 (POS/SmartDNS)',
				'192.168.31.213': 'Home Assistant 智能中控',
				'192.168.31.220': '联想 Y9000X 笔记本'
			};
			var ipName = {};
			Object.keys(hints).forEach(function(mac) {
				var h = hints[mac] || {};
				var nm = h.name || '';
				(h.ipaddrs || []).forEach(function(ip) {
					if (ip && nm) ipName[ip] = nm;
				});
			});
			leases.forEach(function(l) {
				if (l.ipaddr && l.hostname && l.hostname !== '*') {
					ipName[l.ipaddr] = ipName[l.ipaddr] || l.hostname;
				}
			});
			Object.keys(cnAlias).forEach(function(ip) {
				ipName[ip] = cnAlias[ip];
			});

			var devs = {};
			var nextMap = {};

			conns.forEach(function(c) {
				var src = c.src || '', dst = c.dst || '';
				var lanIp = '', remoteIp = '', remotePort = '', rxBytes = 0, txBytes = 0;
				var b1 = Number(c.bytes || 0);
				// OpenWrt getConntrackList 常见格式：c.bytes 为总字节或含 repl_bytes
				var origB = Number(c.orig_bytes != null ? c.orig_bytes : (c.bytes || 0));
				var replB = Number(c.repl_bytes != null ? c.repl_bytes : 0);

				if (isLanIp(src) && !isLanIp(dst)) {
					lanIp = src; remoteIp = dst; remotePort = c.dport || '';
					txBytes = origB; rxBytes = replB;
				} else if (isLanIp(dst) && !isLanIp(src)) {
					lanIp = dst; remoteIp = src; remotePort = c.sport || '';
					rxBytes = origB; txBytes = replB;
				} else {
					return;
				}

				var totB = rxBytes + txBytes;
				var key = (c.layer4 || '') + '|' + src + ':' + (c.sport || '') + '>' + dst + ':' + (c.dport || '');
				nextMap[key] = { rx: rxBytes, tx: txBytes, tot: totB };

				var rxSpd = 0, txSpd = 0;
				if (dtSec > 0 && self.prevMap[key]) {
					var drx = rxBytes - self.prevMap[key].rx;
					var dtx = txBytes - self.prevMap[key].tx;
					if (drx > 0) rxSpd = drx / dtSec;
					if (dtx > 0) txSpd = dtx / dtSec;
				}

				if (!devs[lanIp]) {
					devs[lanIp] = {
						ip: lanIp,
						name: ipName[lanIp] || '未知设备',
						rxSpeed: 0,
						txSpeed: 0,
						totalBytes: 0,
						conns: 0,
						maxSingleBytes: 0,
						flows: []
					};
				}
				var d = devs[lanIp];
				d.rxSpeed += rxSpd;
				d.txSpeed += txSpd;
				d.totalBytes += totB;
				d.conns += 1;
				if (totB > d.maxSingleBytes) d.maxSingleBytes = totB;
				d.flows.push({
					proto: c.layer4 || '',
					remoteIp: remoteIp,
					remotePort: remotePort,
					rxBytes: rxBytes,
					txBytes: txBytes,
					totalBytes: totB,
					speed: rxSpd + txSpd
				});
			});

			self.prevMap = nextMap;
			self.prevTs = now;

			var list = Object.keys(devs).map(function(k) { return devs[k]; });
			if (self.filterText) {
				list = list.filter(function(d) {
					return d.ip.toLowerCase().indexOf(self.filterText) !== -1 || d.name.toLowerCase().indexOf(self.filterText) !== -1;
				});
			}

			list.sort(function(a, b) {
				if (self.sortBy === 'bytes') return b.totalBytes - a.totalBytes;
				if (self.sortBy === 'conns') return b.conns - a.conns;
				var sa = a.rxSpeed + a.txSpeed, sb = b.rxSpeed + b.txSpeed;
				if (Math.abs(sb - sa) > 100) return sb - sa;
				return b.totalBytes - a.totalBytes;
			});

			var sumEl = document.getElementById('dtSummary');
			if (sumEl) {
				var totRx = list.reduce(function(s, x) { return s + x.rxSpeed; }, 0);
				var totTx = list.reduce(function(s, x) { return s + x.txSpeed; }, 0);
				sumEl.textContent = '在线有流量设备 ' + list.length + ' 台 · 总连接 ' + conns.length + ' 条 · 实时总下载 ' + fmtSpeed(totRx) + ' / 上传 ' + fmtSpeed(totTx);
			}

			var tbl = document.getElementById('dtDevTable');
			if (tbl) {
				while (tbl.rows.length > 1) tbl.deleteRow(1);
				if (!list.length) {
					var tr0 = tbl.insertRow(-1);
					tr0.className = 'tr';
					var td0 = tr0.insertCell(-1);
					td0.colSpan = 7;
					td0.className = 'td center';
					td0.textContent = '当前暂无匹配的活跃外网流量连接';
				} else {
					list.forEach(function(d) {
						var spd = d.rxSpeed + d.txSpeed;
						var isWarn = (d.conns >= 80) || (spd >= 2097152) || (d.maxSingleBytes >= 52428800);
						var warnTxt = [];
						if (d.conns >= 80) warnTxt.push('连接数高(' + d.conns + ')');
						if (spd >= 2097152) warnTxt.push('高网速(' + fmtSpeed(spd) + ')');
						if (d.maxSingleBytes >= 52428800) warnTxt.push('大流量连接');
						var statusHtml = warnTxt.length
							? '<span style="color:#dc2626;font-weight:700;">⚠️ ' + warnTxt.join(' · ') + '</span>'
							: '<span style="color:#16a34a;">正常</span>';

						var tr = tbl.insertRow(-1);
						tr.className = 'tr';
						if (isWarn) tr.style.background = 'rgba(239,68,68,0.08)';
						if (self.selectedIp === d.ip) tr.style.outline = '2px solid #2563eb';

						tr.appendChild(E('td', { 'class': 'td' }, [
							E('strong', {}, d.name),
							E('div', { 'style': 'font-size:11px;color:#64748b;' }, d.ip)
						]));
						tr.appendChild(E('td', { 'class': 'td right', 'style': 'font-weight:700;color:#2563eb;' }, fmtSpeed(d.rxSpeed)));
						tr.appendChild(E('td', { 'class': 'td right', 'style': 'color:#0f766e;' }, fmtSpeed(d.txSpeed)));
						tr.appendChild(E('td', { 'class': 'td right', 'style': 'font-weight:600;' }, fmtBytes(d.totalBytes)));
						tr.appendChild(E('td', { 'class': 'td right' }, String(d.conns)));
						var stTd = E('td', { 'class': 'td' });
						stTd.innerHTML = statusHtml;
						tr.appendChild(stTd);
						tr.appendChild(E('td', { 'class': 'td' }, [
							E('button', {
								'type': 'button',
								'class': 'btn cbi-button cbi-button-action',
								'click': function() {
									self.selectedIp = (self.selectedIp === d.ip) ? '' : d.ip;
									self.renderDetail(devs[self.selectedIp]);
								}
							}, self.selectedIp === d.ip ? '收起' : '查去向')
						]));
					});
				}
			}

			if (self.selectedIp && devs[self.selectedIp]) {
				self.renderDetail(devs[self.selectedIp]);
			} else if (self.selectedIp) {
				var box = document.getElementById('dtDetailBox');
				if (box) box.style.display = 'none';
			}
		});
	},

	renderDetail: function(dev) {
		var self = this;
		var box = document.getElementById('dtDetailBox');
		if (!box) return;
		if (!dev) { box.style.display = 'none'; return; }
		box.style.display = '';

		// 按目标 IP + 端口汇总，避免同服务几十条连接太乱
		var agg = {};
		dev.flows.forEach(function(f) {
			var k = f.remoteIp + '|' + f.remotePort + '|' + f.proto;
			if (!agg[k]) {
				agg[k] = { remoteIp: f.remoteIp, remotePort: f.remotePort, proto: f.proto, count: 0, rxBytes: 0, txBytes: 0, totalBytes: 0, speed: 0 };
			}
			agg[k].count += 1;
			agg[k].rxBytes += f.rxBytes;
			agg[k].txBytes += f.txBytes;
			agg[k].totalBytes += f.totalBytes;
			agg[k].speed += f.speed;
		});

		var rows = Object.keys(agg).map(function(k) { return agg[k]; });
		rows.sort(function(a, b) {
			if (Math.abs(b.speed - a.speed) > 100) return b.speed - a.speed;
			return b.totalBytes - a.totalBytes;
		});

		// 异步反查未知 IP 域名
		var needLookup = [];
		rows.slice(0, 15).forEach(function(r) {
			if (r.remoteIp && !self.rdnsCache[r.remoteIp]) needLookup.push(r.remoteIp);
		});
		if (needLookup.length > 0) {
			callRrdns(needLookup, 1200, 15).then(function(rmap) {
				Object.keys(rmap || {}).forEach(function(ip) {
					if (rmap[ip]) self.rdnsCache[ip] = rmap[ip];
				});
			}).catch(function() {});
		}

		var dtbl = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, '目标外网 IP / 反查域名'),
				E('th', { 'class': 'th' }, '协议 / 端口'),
				E('th', { 'class': 'th right' }, '连接数'),
				E('th', { 'class': 'th right' }, '实时总速率'),
				E('th', { 'class': 'th right' }, '下载 / 上传累计')
			])
		]);

		rows.slice(0, 40).forEach(function(r) {
			var host = self.rdnsCache[r.remoteIp] || '';
			var tr = dtbl.insertRow(-1);
			tr.className = 'tr';
			tr.appendChild(E('td', { 'class': 'td' }, [
				E('strong', {}, r.remoteIp),
				host ? E('div', { 'style': 'font-size:11px;color:#0284c7;' }, host) : E('span')
			]));
			tr.appendChild(E('td', { 'class': 'td' }, (r.proto || '').toUpperCase() + ' · ' + portLabel(r.remotePort, r.proto)));
			tr.appendChild(E('td', { 'class': 'td right' }, String(r.count)));
			tr.appendChild(E('td', { 'class': 'td right', 'style': 'font-weight:700;color:#2563eb;' }, fmtSpeed(r.speed)));
			tr.appendChild(E('td', { 'class': 'td right' }, fmtBytes(r.rxBytes) + ' / ' + fmtBytes(r.txBytes)));
		});

		box.innerHTML = '';
		box.appendChild(E('h3', { 'style': 'margin:0 0 8px;' }, '🔍 ' + dev.name + ' (' + dev.ip + ') 外网去向明细（按目标合并，前 40 项）'));
		box.appendChild(dtbl);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
