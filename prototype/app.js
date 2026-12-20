(() => {
  const OUTBOX_STORAGE_KEY = "fireground_mvp_outbox_v2";
  const HYDRANT_CACHE_KEY = "fireground_hydrants_cache_v1";
  const BOOT_SESSION_ID = `boot-${Math.random().toString(36).slice(2, 10)}`;

  const cfg = window.APP_CONFIG || {};
  const sb =
    window.supabase && cfg.SUPABASE_URL && cfg.SUPABASE_KEY
      ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY)
      : null;

  const DISTRICTS = {
    tucheng: { name: "土城區", center: [24.9725, 121.4435], zoom: 15, bbox: [24.948, 121.418, 24.996, 121.475] },
    shulin: { name: "樹林區", center: [24.9912, 121.4205], zoom: 15, bbox: [24.955, 121.385, 25.02, 121.445] },
    sanxia: { name: "三峽區", center: [24.9344, 121.369], zoom: 15, bbox: [24.9, 121.34, 24.965, 121.41] },
    yingge: { name: "鶯歌區", center: [24.9556, 121.3544], zoom: 15, bbox: [24.935, 121.325, 24.98, 121.375] },
    all: { name: "土樹三鶯四區", center: [24.965, 121.402], zoom: 13, bbox: [24.905, 121.325, 25.015, 121.475] }
  };

  const DUTY_ORDER = ["待命", "出勤中", "已到場", "現場作業中", "勤務結束"];

  let fastDemoThresholds = true;
  const getThresholds = () => (fastDemoThresholds ? { warn: 10, critical: 20 } : { warn: 60, critical: 120 });
  const now = () => Date.now();
  const isoNow = () => new Date().toISOString();

  const state = {
    selectedCommanderVehicle: "A-01",
    activeTruckVehicle: "A-01",
    realtimeConnected: false,
    activeDistrict: "tucheng",
    fireZone: { lat: 24.9725, lng: 121.4435 },
    mapMode: "normal", // 'normal' | 'set_fire' | 'pick_truck_pos'
    vehicles: {},
    hydrants: [],
    hydrantSourceNote: "尚未載入",
    logs: []
  };

  const localMeta = loadLocalMeta();
  const debounceBuffers = {};

  function loadLocalMeta() {
    try {
      const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { seq: 0, outboxes: {}, networkModes: {} };
  }

  function saveLocalMeta() {
    try {
      localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(localMeta));
    } catch (_) {}
  }

  function nextSeq() {
    localMeta.seq += 1;
    saveLocalMeta();
    return localMeta.seq;
  }

  // ==================== Helpers ====================
  function formatClock(ts) {
    if (!ts) return "--";
    const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
    return Number.isNaN(d.getTime()) ? "--" : d.toTimeString().slice(0, 8);
  }

  function formatDuration(ms) {
    if (ms == null || ms < 0) return "—";
    const totalSec = Math.floor(ms / 1000);
    const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const s = String(totalSec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    if (lat1 == null || lng1 == null || lat2 == null || lng2 == null) return Infinity;
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
  }

  function isStateSatisfied(v, cmdText) {
    switch (cmdText) {
      case "開始供水":
        return v.supplyState === "供水中";
      case "停止供水":
        return v.supplyState === "已停止供水" || v.supplyState === "未供水";
      case "開始補水":
        return v.refillState === "補水中";
      case "結束補水":
        return v.refillState === "已結束補水" || v.refillState === "未補水";
      default:
        return false;
    }
  }

  function mapDbCommand(row) {
    if (!row) return null;
    return {
      id: row.id,
      version: row.version,
      text: row.command_state,
      status: row.command_status,
      satisfiedOnArrival: row.satisfied_on_arrival,
      issuedAt: row.issued_at ? new Date(row.issued_at).getTime() : null,
      deliveredAt: row.delivered_at ? new Date(row.delivered_at).getTime() : null,
      satisfiedAt: row.satisfied_at ? new Date(row.satisfied_at).getTime() : null,
      centralConfirmedAt: row.central_confirmed_at ? new Date(row.central_confirmed_at).getTime() : null
    };
  }

  // ==================== Leaflet Map ====================
  let map = null;
  let hydrantLayer = null;
  let linkLayer = null;
  let truckLayer = null;
  let fireMarker = null;

  function initMap() {
    if (!window.L || map) return;
    const d = DISTRICTS[state.activeDistrict];
    map = L.map("tacticalMap", { zoomControl: true }).setView(d.center, d.zoom);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap",
      maxZoom: 19
    }).addTo(map);

    hydrantLayer = L.layerGroup().addTo(map);
    linkLayer = L.layerGroup().addTo(map);
    truckLayer = L.layerGroup().addTo(map);

    map.on("click", async (e) => {
      const { lat, lng } = e.latlng;
      if (state.mapMode === "set_fire") {
        state.fireZone = { lat, lng };
        state.mapMode = "normal";
        document.getElementById("btnSetFireMode").classList.remove("active");
        renderMapLayers();
      } else if (state.mapMode === "pick_truck_pos") {
        const v = state.vehicles[state.activeTruckVehicle];
        state.mapMode = "normal";
        document.getElementById("btnPickMapPos").textContent = "🗺️ 在指揮官地圖點選此車位置（無 GPS 測試用）";
        if (v) {
          v.gpsLat = Number(lat.toFixed(7));
          v.gpsLng = Number(lng.toFixed(7));
          v.gpsUpdatedAt = now();
          await onVehicleStateChanged(v, "gps_update", "車輛位置", `${v.gpsLat}, ${v.gpsLng}`);
        }
      }
    });
  }

  function renderMapLayers() {
    if (!map) return;
    hydrantLayer.clearLayers();
    linkLayer.clearLayers();
    truckLayer.clearLayers();

    // 1. Fire Zone marker
    if (fireMarker) map.removeLayer(fireMarker);
    fireMarker = L.marker([state.fireZone.lat, state.fireZone.lng], {
      icon: L.divIcon({
        className: "leaflet-truck-marker",
        html: `<div class="fire-pin-badge">🔥 火點</div>`,
        iconSize: [0, 0]
      })
    }).addTo(map);

    // Track which hydrants are actively used by trucks
    const usedHydrantIds = new Set(
      Object.values(state.vehicles)
        .filter((v) => v.sourceType === "hydrant" && v.sourceId)
        .map((v) => v.sourceId)
    );

    // 2. Real Hydrant Markers
    state.hydrants.forEach((h) => {
      const isUsed = usedHydrantIds.has(h.id);
      const marker = L.circleMarker([h.lat, h.lng], {
        radius: isUsed ? 8 : 5,
        color: isUsed ? "#ffffff" : "#06b6d4",
        weight: isUsed ? 2.5 : 1.5,
        fillColor: isUsed ? "#22c55e" : "#06b6d4",
        fillOpacity: isUsed ? 0.95 : 0.78
      });
      const distFire = haversineMeters(h.lat, h.lng, state.fireZone.lat, state.fireZone.lng);
      marker.bindPopup(
        `<strong>💧 ${h.label}</strong><br/>型式：${h.hydrantType}${h.diameterMm ? ` (${h.diameterMm}mm)` : ""}<br/>距火點：約 ${distFire} m<br/>來源：${h.source}`
      );
      marker.addTo(hydrantLayer);
    });

    // 3. Water Relay Lines (Hydrant -> Truck -> Truck -> Fire)
    const hydrantMap = new Map(state.hydrants.map((h) => [h.id, h]));

    Object.values(state.vehicles).forEach((v) => {
      if (v.gpsLat == null || v.gpsLng == null) return;

      // Intake line (from hydrant or relay truck)
      if (v.sourceType === "hydrant" && v.sourceId && hydrantMap.has(v.sourceId)) {
        const h = hydrantMap.get(v.sourceId);
        L.polyline(
          [
            [h.lat, h.lng],
            [v.gpsLat, v.gpsLng]
          ],
          { color: "#06b6d4", weight: 3.5, dashArray: "6 6", opacity: 0.9 }
        )
          .bindTooltip(`${h.label} ➔ ${v.id} (補水)`)
          .addTo(linkLayer);
      } else if (v.sourceType === "vehicle" && v.sourceId && state.vehicles[v.sourceId]) {
        const src = state.vehicles[v.sourceId];
        if (src.gpsLat != null && src.gpsLng != null) {
          const isFlowing = src.supplyState === "供水中";
          L.polyline(
            [
              [src.gpsLat, src.gpsLng],
              [v.gpsLat, v.gpsLng]
            ],
            {
              color: isFlowing ? "#38bdf8" : "#64748b",
              weight: isFlowing ? 4 : 2.5,
              dashArray: isFlowing ? null : "5 5",
              opacity: 0.92
            }
          )
            .bindTooltip(`${src.id} ➔ ${v.id} (${isFlowing ? "中繼供水中" : "中繼已停水"})`)
            .addTo(linkLayer);
        }
      }

      // Attack line to fire zone
      if (v.targetType === "fire" && (v.supplyState === "供水中" || v.hoseCount > 0)) {
        const active = v.supplyState === "供水中";
        L.polyline(
          [
            [v.gpsLat, v.gpsLng],
            [state.fireZone.lat, state.fireZone.lng]
          ],
          {
            color: active ? "#f97316" : "#64748b",
            weight: active ? 4 : 2,
            dashArray: active ? null : "4 6",
            opacity: 0.88
          }
        )
          .bindTooltip(`${v.id} ➔ 火點 (${v.hoseCount} 條水線)`)
          .addTo(linkLayer);
      }
    });

    // 4. Truck Markers
    Object.values(state.vehicles).forEach((v) => {
      if (v.gpsLat == null || v.gpsLng == null) return;
      const pct = v.tankCapacity > 0 ? Math.round((v.tankLiters / v.tankCapacity) * 100) : 0;
      const tankCls = pct < 20 ? "tank-low" : pct < 50 ? "tank-mid" : "tank-ok";
      const selCls = v.id === state.selectedCommanderVehicle ? "selected" : "";
      const offCls = v.network === "offline" ? "offline" : "";

      const icon = L.divIcon({
        className: "leaflet-truck-marker",
        html: `
          <div class="truck-pin-card ${tankCls} ${selCls} ${offCls}">
            <strong>🚒 ${v.id} ${v.supplyState === "供水中" ? "💧" : ""}</strong>
            <span>${v.tankLiters}L (${pct}%) · ${v.hoseCount}線</span>
          </div>
        `,
        iconSize: [0, 0]
      });

      const m = L.marker([v.gpsLat, v.gpsLng], { icon });
      m.on("click", () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel();
      });
      m.addTo(truckLayer);
    });
  }

  // ==================== Real Hydrants (OSM Overpass + Supabase) ====================
  function loadCachedHydrants(districtKey) {
    try {
      const raw = localStorage.getItem(`${HYDRANT_CACHE_KEY}_${districtKey}`);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return [];
  }

  function saveCachedHydrants(districtKey, list) {
    try {
      localStorage.setItem(`${HYDRANT_CACHE_KEY}_${districtKey}`, JSON.stringify(list));
    } catch (_) {}
  }

  async function loadHydrantsForDistrict(districtKey, forceNetwork = false) {
    const d = DISTRICTS[districtKey] || DISTRICTS.tucheng;
    const badge = document.getElementById("hydrantCountBadge");
    if (badge) {
      badge.className = "pill pill-blue";
      badge.textContent = `正在載入 ${d.name} 消防栓...`;
    }

    // 1. Load cached first for instant UI
    const cached = loadCachedHydrants(districtKey);
    if (cached.length > 0 && !forceNetwork) {
      state.hydrants = cached;
      state.hydrantSourceNote = `${d.name} 快取 (${cached.length} 支)`;
      updateHydrantBadge();
      renderMapLayers();
      renderTruckPanel();
    }

    // 2. Load from Supabase hydrants table (if any)
    const dbHydrants = [];
    if (sb) {
      const { data } = await sb.from("hydrants").select("*").limit(500);
      if (data && data.length > 0) {
        data.forEach((row) => {
          dbHydrants.push({
            id: row.id,
            lat: Number(row.lat),
            lng: Number(row.lng),
            hydrantType: row.hydrant_type || "地上式",
            diameterMm: row.diameter_mm || null,
            label: row.address_note || `${row.district}消防栓`,
            source: "資料庫"
          });
        });
      }
    }

    // 3. Query OSM Overpass API
    const [south, west, north, east] = d.bbox;
    const query = `[out:json][timeout:18];node["emergency"="fire_hydrant"](${south},${west},${north},${east});out body;`;
    const endpoints = [
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter"
    ];

    let osmHydrants = [];
    for (const url of endpoints) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 16000);
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `data=${encodeURIComponent(query)}`,
          signal: controller.signal
        });
        clearTimeout(timer);

        if (!resp.ok) continue;
        const json = await resp.json();
        if (json && Array.isArray(json.elements)) {
          osmHydrants = json.elements.map((el) => {
            const tags = el.tags || {};
            const typeRaw = tags["fire_hydrant:type"];
            const hydrantType =
              typeRaw === "underground" ? "地下式" : typeRaw === "pillar" ? "地上式" : "消防栓";
            const dia = tags["fire_hydrant:diameter"] ? parseInt(tags["fire_hydrant:diameter"], 10) : null;
            const street = tags["addr:street"] || tags.name || tags.ref || "";
            return {
              id: `OSM-${el.id}`,
              lat: el.lat,
              lng: el.lon,
              hydrantType,
              diameterMm: Number.isNaN(dia) ? null : dia,
              label: street ? `${street} (${hydrantType})` : `${d.name} #${String(el.id).slice(-4)}`,
              source: "OSM 真實圖資"
            };
          });
          break;
        }
      } catch (_) {
        // try next mirror
      }
    }

    const mergedMap = new Map();
    [...dbHydrants, ...osmHydrants].forEach((h) => mergedMap.set(h.id, h));
    const merged = Array.from(mergedMap.values());

    if (merged.length > 0) {
      state.hydrants = merged;
      saveCachedHydrants(districtKey, merged);
      state.hydrantSourceNote = `${d.name} 真實消防栓 ${merged.length} 支`;
    } else if (cached.length > 0) {
      state.hydrants = cached;
      state.hydrantSourceNote = `${d.name} 離線快取 ${cached.length} 支`;
    } else {
      state.hydrants = [];
      state.hydrantSourceNote = `${d.name} 暫無 OSM 資料（可點重試）`;
    }

    updateHydrantBadge();
    renderMapLayers();
    renderTruckPanel();
  }

  function updateHydrantBadge() {
    const badge = document.getElementById("hydrantCountBadge");
    if (!badge) return;
    badge.className = state.hydrants.length > 0 ? "pill pill-green" : "pill pill-amber";
    badge.textContent = `💧 ${state.hydrantSourceNote}`;
  }

  // ==================== Supabase Initial Load & Realtime ====================
  async function loadFromSupabase() {
    if (!sb) return;

    const [vehRes, stateRes, cmdRes, logRes] = await Promise.all([
      sb.from("vehicles").select("*").order("id"),
      sb.from("vehicle_current_state").select("*"),
      sb.from("commands").select("*").order("version", { ascending: false }),
      sb.from("command_logs").select("*").order("created_at", { ascending: false }).limit(30)
    ]);

    if (vehRes.error) {
      console.error("讀取 vehicles 失敗:", vehRes.error);
      updateSyncBadge("資料庫連線失敗", "pill-red");
      return;
    }

    const stateMap = {};
    (stateRes.data || []).forEach((s) => {
      stateMap[s.vehicle_id] = s;
    });

    const latestCmdMap = {};
    (cmdRes.data || []).forEach((c) => {
      if (!latestCmdMap[c.vehicle_id]) {
        latestCmdMap[c.vehicle_id] = mapDbCommand(c);
      }
    });

    const fallbackCoords = {
      "A-01": [24.9721, 121.4428],
      "B-02": [24.9736, 121.4446],
      "C-03": [24.9712, 121.4449]
    };

    (vehRes.data || []).forEach((v) => {
      const s = stateMap[v.id] || {};
      const outbox = localMeta.outboxes[v.id] || [];
      const localNet = localMeta.networkModes[v.id] || s.network_mode || "online";
      const fb = fallbackCoords[v.id] || [24.9725, 121.4435];

      state.vehicles[v.id] = {
        id: v.id,
        name: v.name,
        tankCapacity: v.tank_capacity || 3000,
        dutyState: s.duty_state || "待命",
        supplyState: s.supply_state || "未供水",
        refillState: s.refill_state || "未補水",
        hoseCount: s.hose_count ?? 0,
        tankLiters: s.tank_liters ?? 0,
        gpsLat: s.gps_lat != null ? Number(s.gps_lat) : fb[0],
        gpsLng: s.gps_lng != null ? Number(s.gps_lng) : fb[1],
        gpsUpdatedAt: s.last_sync_at ? new Date(s.last_sync_at).getTime() : null,
        sourceType: s.source_type || "none",
        sourceId: s.source_id || null,
        sourceLabel: s.source_label || "無／自車水箱",
        targetType: s.target_type || "fire",
        targetId: s.target_id || "火點",
        network: localNet,
        lastSyncAt: s.last_sync_at ? new Date(s.last_sync_at).getTime() : now(),
        pendingReportSync: outbox.length > 0,
        outbox,
        command: latestCmdMap[v.id] || null
      };
    });

    state.logs = (logRes.data || []).map((l) => ({
      id: l.id,
      time: formatClock(l.created_at),
      category: l.category,
      vehicleId: l.vehicle_id || "全場",
      note: l.note
    }));

    for (const v of Object.values(state.vehicles)) {
      if (v.network !== "offline" && v.command && v.command.status === "pending_delivery" && !v.command.deliveredAt) {
        await ackCommandDelivery(v);
      }
    }

    renderAll();
  }

  function setupRealtime() {
    if (!sb) return;

    sb.channel("fireground-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "vehicle_current_state" },
        (payload) => {
          const s = payload.new;
          if (!s || !state.vehicles[s.vehicle_id]) return;
          const v = state.vehicles[s.vehicle_id];
          if (v.network === "offline" && v.outbox.length > 0) return;

          v.dutyState = s.duty_state;
          v.supplyState = s.supply_state;
          v.refillState = s.refill_state;
          v.hoseCount = s.hose_count;
          v.tankLiters = s.tank_liters;
          if (s.gps_lat != null) v.gpsLat = Number(s.gps_lat);
          if (s.gps_lng != null) v.gpsLng = Number(s.gps_lng);
          v.sourceType = s.source_type || "none";
          v.sourceId = s.source_id || null;
          v.sourceLabel = s.source_label || "無／自車水箱";
          v.targetType = s.target_type || "fire";
          v.targetId = s.target_id || "火點";
          v.lastSyncAt = s.last_sync_at ? new Date(s.last_sync_at).getTime() : now();
          renderAll();
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "commands" },
        async (payload) => {
          const row = payload.new;
          if (!row || !state.vehicles[row.vehicle_id]) return;
          const v = state.vehicles[row.vehicle_id];
          const incoming = mapDbCommand(row);
          if (v.command && incoming.version < v.command.version) return;
          v.command = incoming;
          renderAll();
          if (v.network !== "offline" && incoming.status === "pending_delivery" && !incoming.deliveredAt) {
            await ackCommandDelivery(v);
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "command_logs" },
        (payload) => {
          const l = payload.new;
          if (!l || state.logs.some((x) => x.id === l.id)) return;
          state.logs.unshift({
            id: l.id,
            time: formatClock(l.created_at),
            category: l.category,
            vehicleId: l.vehicle_id || "全場",
            note: l.note
          });
          renderCommanderPanel();
        }
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          state.realtimeConnected = true;
          updateSyncBadge("Supabase Realtime 已連線", "pill-green");
        } else if (status === "CLOSED" || status === "CHANNEL_ERROR") {
          state.realtimeConnected = false;
          updateSyncBadge("Realtime 重連中...", "pill-amber");
        }
      });
  }

  function updateSyncBadge(text, pillClass) {
    const el = document.getElementById("cmdSyncClock");
    if (!el) return;
    el.textContent = text;
    el.className = `pill ${pillClass}`;
  }

  // ==================== Command Lifecycle ====================
  async function issueCommand(vehicleId, cmdText) {
    if (!sb) return;
    const { data, error } = await sb.rpc("issue_command", {
      p_vehicle_id: vehicleId,
      p_command_state: cmdText
    });
    if (error) return console.error("發布命令失敗:", error);

    const v = state.vehicles[vehicleId];
    if (v && data) {
      v.command = mapDbCommand(data);
      renderAll();
      if (v.network !== "offline") await ackCommandDelivery(v);
    }
  }

  async function ackCommandDelivery(v) {
    if (!sb || !v.command || v.command.deliveredAt || v.command.status === "cancelled") return;
    const tIso = isoNow();
    const satisfied = isStateSatisfied(v, v.command.text);

    const { data, error } = await sb
      .from("commands")
      .update({
        delivered_at: tIso,
        command_status: satisfied ? "satisfied" : "pending_execution",
        satisfied_on_arrival: satisfied,
        satisfied_at: satisfied ? tIso : null,
        central_confirmed_at: satisfied ? tIso : null
      })
      .eq("id", v.command.id)
      .eq("command_status", "pending_delivery")
      .select()
      .single();

    if (!error && data) {
      v.command = mapDbCommand(data);
      renderAll();
    }
  }

  async function cancelCommand(vehicleId) {
    const v = state.vehicles[vehicleId];
    if (!sb || !v || !v.command) return;
    const { data, error } = await sb
      .from("commands")
      .update({ command_status: "cancelled", cancelled_at: isoNow() })
      .eq("id", v.command.id)
      .select()
      .single();
    if (!error && data) {
      v.command = mapDbCommand(data);
      renderAll();
    }
  }

  // ==================== Vehicle State Update + Outbox ====================
  async function onVehicleStateChanged(v, eventType, fieldLabel, newValue) {
    const t = now();
    const tIso = new Date(t).toISOString();
    const seq = nextSeq();
    const eventId = `evt-${v.id}-${BOOT_SESSION_ID}-${seq}`;

    if (v.command && v.command.deliveredAt && v.command.status !== "cancelled") {
      if (isStateSatisfied(v, v.command.text)) {
        if (!v.command.satisfiedAt) v.command.satisfiedAt = t;
        v.command.status = "satisfied";
      } else {
        v.command.satisfiedAt = null;
        v.command.centralConfirmedAt = null;
        v.command.status = "pending_execution";
      }
    }

    const evtPacket = {
      event_id: eventId,
      vehicle_id: v.id,
      device_id: `tablet-${v.id}`,
      boot_session_id: BOOT_SESSION_ID,
      sequence_number: seq,
      event_type: eventType,
      source_type: v.network === "relay" ? "relay" : "truck_app",
      payload: {
        field: fieldLabel,
        value: newValue,
        duty_state: v.dutyState,
        supply_state: v.supplyState,
        refill_state: v.refillState,
        hose_count: v.hoseCount,
        tank_liters: v.tankLiters,
        gps_lat: v.gpsLat,
        gps_lng: v.gpsLng,
        source_type: v.sourceType,
        source_id: v.sourceId,
        target_type: v.targetType,
        target_id: v.targetId
      },
      event_timestamp: tIso
    };

    if (v.network === "offline") {
      v.pendingReportSync = true;
      v.outbox.push(evtPacket);
      localMeta.outboxes[v.id] = v.outbox;
      saveLocalMeta();
      renderAll();
      return;
    }

    await syncVehiclePacketToCentral(v, evtPacket);
    renderAll();
  }

  async function syncVehiclePacketToCentral(v, evtPacket) {
    if (!sb) return;
    const tIso = isoNow();

    await sb.from("event_logs").upsert(evtPacket, { onConflict: "event_id", ignoreDuplicates: true });

    await sb.from("vehicle_current_state").upsert({
      vehicle_id: v.id,
      duty_state: v.dutyState,
      supply_state: v.supplyState,
      refill_state: v.refillState,
      hose_count: v.hoseCount,
      tank_liters: v.tankLiters,
      gps_lat: v.gpsLat,
      gps_lng: v.gpsLng,
      source_type: v.sourceType,
      source_id: v.sourceId,
      source_label: v.sourceLabel,
      target_type: v.targetType,
      target_id: v.targetId,
      network_mode: v.network,
      last_event_id: evtPacket.event_id,
      last_boot_session_id: BOOT_SESSION_ID,
      last_sequence_number: evtPacket.sequence_number,
      last_sync_at: tIso,
      updated_at: tIso
    });

    await sb.from("sync_logs").insert({
      event_id: evtPacket.event_id,
      source_vehicle_id: v.id,
      relay_vehicle_id: v.network === "relay" ? "B-02" : null,
      ack_stage: "central_received"
    });

    v.lastSyncAt = now();
    v.pendingReportSync = false;

    if (v.command && v.command.deliveredAt && v.command.status !== "cancelled") {
      const satisfied = isStateSatisfied(v, v.command.text);
      const { data } = await sb
        .from("commands")
        .update({
          command_status: satisfied ? "satisfied" : "pending_execution",
          satisfied_at: satisfied ? (v.command.satisfiedAt ? new Date(v.command.satisfiedAt).toISOString() : tIso) : null,
          central_confirmed_at: satisfied ? tIso : null
        })
        .eq("id", v.command.id)
        .select()
        .single();

      if (data) v.command = mapDbCommand(data);
    }
  }

  async function setVehicleNetwork(vehicleId, netMode) {
    const v = state.vehicles[vehicleId];
    if (!v) return;
    v.network = netMode;
    localMeta.networkModes[vehicleId] = netMode;
    saveLocalMeta();

    if (netMode !== "offline" && sb) {
      if (v.outbox.length > 0) {
        const queued = [...v.outbox];
        v.outbox = [];
        localMeta.outboxes[vehicleId] = [];
        saveLocalMeta();
        for (const pkt of queued) await syncVehiclePacketToCentral(v, pkt);
      } else {
        await sb
          .from("vehicle_current_state")
          .update({ network_mode: netMode, last_sync_at: isoNow() })
          .eq("vehicle_id", vehicleId);
      }
      if (v.command && !v.command.deliveredAt && v.command.status === "pending_delivery") {
        await ackCommandDelivery(v);
      }
    } else if (netMode === "offline" && sb) {
      await sb.from("vehicle_current_state").update({ network_mode: "offline" }).eq("vehicle_id", vehicleId);
    }
    renderAll();
  }

  // ==================== 10s Debounced Stepper ====================
  function adjustStepper(vehicleId, field, delta) {
    const v = state.vehicles[vehicleId];
    if (!v) return;

    if (!debounceBuffers[vehicleId]) {
      debounceBuffers[vehicleId] = {
        hose: { delta: 0, timer: null, deadline: 0, base: v.hoseCount },
        tank: { delta: 0, timer: null, deadline: 0, base: v.tankLiters }
      };
    }

    const buf = debounceBuffers[vehicleId][field];

    if (field === "hose") {
      const next = v.hoseCount + delta;
      if (next < 0) return;
      if (!buf.timer) buf.base = v.hoseCount;
      v.hoseCount = next;
      buf.delta = v.hoseCount - buf.base;
    } else if (field === "tank") {
      const next = Math.max(0, Math.min(v.tankCapacity, v.tankLiters + delta));
      if (next === v.tankLiters) return;
      if (!buf.timer) buf.base = v.tankLiters;
      v.tankLiters = next;
      buf.delta = v.tankLiters - buf.base;
    }

    if (buf.timer) clearTimeout(buf.timer);
    buf.deadline = now() + 10000;

    buf.timer = setTimeout(() => {
      const finalDelta = buf.delta;
      buf.timer = null;
      buf.delta = 0;
      buf.deadline = 0;
      if (finalDelta !== 0) {
        onVehicleStateChanged(
          v,
          "stepper_batch",
          field === "hose" ? "水線數量" : "水箱水量",
          field === "hose" ? `${v.hoseCount} 條` : `${v.tankLiters} L`
        );
      } else {
        renderTruckPanel();
      }
    }, 10000);

    renderTruckPanel();
  }

  // ==================== Driver GPS ====================
  function updateDriverGps() {
    const v = state.vehicles[state.activeTruckVehicle];
    if (!v) return;
    const btn = document.getElementById("btnUpdateGps");
    if (!navigator.geolocation) {
      alert("此裝置不支援 GPS，請使用下方「Demo 模擬設定」在地圖上點選位置。");
      return;
    }

    btn.textContent = "📍 定位中...";
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        v.gpsLat = Number(pos.coords.latitude.toFixed(7));
        v.gpsLng = Number(pos.coords.longitude.toFixed(7));
        v.gpsUpdatedAt = now();
        btn.textContent = "📍 定位完成";
        setTimeout(() => {
          btn.textContent = "📍 定位車位";
        }, 2000);
        if (map) map.setView([v.gpsLat, v.gpsLng], 16);
        await onVehicleStateChanged(v, "gps_update", "車輛位置", `${v.gpsLat}, ${v.gpsLng}`);
      },
      () => {
        btn.textContent = "📍 定位失敗";
        setTimeout(() => {
          btn.textContent = "📍 定位車位";
        }, 2500);
        alert("無法取得 GPS（可能未授權定位），可使用下方「Demo 模擬設定」在地圖點選位置。");
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  }

  // ==================== Rendering: Commander ====================
  function renderRelayChains() {
    const container = document.getElementById("relayChainList");
    if (!container) return;

    const vehicles = Object.values(state.vehicles);
    if (vehicles.length === 0) {
      container.innerHTML = `<span class="muted">尚無車輛資料</span>`;
      return;
    }

    // Find terminal vehicles (attacking fire or not relaying to another truck)
    const chains = [];
    const visited = new Set();

    vehicles.forEach((v) => {
      if (v.targetType !== "fire") return;
      const chain = [];
      let cur = v;
      let hasWarn = false;
      const guard = new Set();

      while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        visited.add(cur.id);
        const pct = cur.tankCapacity > 0 ? Math.round((cur.tankLiters / cur.tankCapacity) * 100) : 0;
        if (pct < 20 || cur.network === "offline" || (cur !== v && cur.supplyState !== "供水中")) {
          hasWarn = true;
        }
        chain.unshift({
          type: "vehicle",
          label: `🚒 ${cur.id} (${cur.tankLiters}L·${pct}%)`,
          warn: cur.supplyState !== "供水中" || pct < 20
        });
        if (cur.sourceType === "hydrant" && cur.sourceLabel) {
          chain.unshift({ type: "hydrant", label: `💧 ${cur.sourceLabel}` });
          break;
        } else if (cur.sourceType === "vehicle" && cur.sourceId && state.vehicles[cur.sourceId]) {
          cur = state.vehicles[cur.sourceId];
        } else {
          break;
        }
      }

      chain.push({
        type: "fire",
        label: `🔥 ${v.hoseCount} 條水線 (${v.supplyState})`
      });
      chains.push({ chain, hasWarn });
    });

    container.innerHTML = chains
      .map(
        ({ chain, hasWarn }) => `
      <div class="relay-chain-item ${hasWarn ? "warn" : ""}">
        ${chain
          .map((n) => `<span class="relay-node">${n.label}</span>`)
          .join(`<span class="relay-arrow">➔</span>`)}
        ${hasWarn ? `<span class="pill pill-amber">⚠️ 留意上游供水／低水量</span>` : ""}
      </div>`
      )
      .join("");
  }

  function renderCommanderPanel() {
    const t = now();
    renderMapLayers();
    renderRelayChains();

    const tbody = document.getElementById("vehicleTableBody");
    tbody.innerHTML = "";
    Object.values(state.vehicles).forEach((v) => {
      const tr = document.createElement("tr");
      tr.className = `vehicle-row ${v.id === state.selectedCommanderVehicle ? "selected" : ""}`;
      tr.onclick = () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel();
      };

      const pct = v.tankCapacity > 0 ? Math.round((v.tankLiters / v.tankCapacity) * 100) : 0;
      const barColor = pct < 20 ? "#ef4444" : pct < 50 ? "#f59e0b" : "#22c55e";

      const srcText = v.sourceType === "none" ? "自車" : v.sourceLabel || v.sourceId || "—";
      const tgtText = v.targetType === "fire" ? `火點(${v.hoseCount}線)` : v.targetId || "—";

      const netPill =
        v.network === "online"
          ? `<span class="pill pill-green">在線</span>`
          : v.network === "relay"
          ? `<span class="pill pill-blue">中繼</span>`
          : `<span class="pill pill-red">離線</span>`;

      const ageSec = Math.max(0, Math.floor((t - v.lastSyncAt) / 1000));
      const gpsTag = v.gpsLat ? `📍${v.gpsLat.toFixed(3)},${v.gpsLng.toFixed(3)}` : "無定位";

      tr.innerHTML = `
        <td><strong>${v.id}</strong></td>
        <td>${v.dutyState}</td>
        <td>${v.supplyState} / ${v.refillState}</td>
        <td>${v.hoseCount} 條</td>
        <td>
          <div class="mini-bar-wrap">
            <div class="mini-bar-bg"><div class="mini-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
            <span>${v.tankLiters}L (${pct}%)</span>
          </div>
        </td>
        <td class="muted">${srcText} ➔ ${tgtText}</td>
        <td>${netPill} <span class="muted">${ageSec}s · ${gpsTag}</span></td>
      `;
      tbody.appendChild(tr);
    });

    const monitorBody = document.getElementById("commandMonitorBody");
    monitorBody.innerHTML = "";
    const thresholds = getThresholds();
    let hasMonitorRows = false;

    Object.values(state.vehicles).forEach((v) => {
      const cmd = v.command;
      if (!cmd || cmd.status === "cancelled" || cmd.status === "superseded") return;
      hasMonitorRows = true;

      const tr = document.createElement("tr");
      tr.className = "monitor-row";
      tr.onclick = () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel();
      };

      let statusHtml = "";
      let undeliveredMs = null;
      let unhandledMs = null;
      let actionHint = "—";

      if (!cmd.deliveredAt) {
        undeliveredMs = t - cmd.issuedAt;
        statusHtml = `<span class="pill pill-red">尚未接收</span>`;
        const sec = undeliveredMs / 1000;
        if (sec >= thresholds.critical) {
          tr.classList.add("row-flash-danger");
          actionHint = `<span class="radio-hint">⚠️ 建議無線電確認通訊</span>`;
        } else if (sec >= thresholds.warn) {
          tr.classList.add("row-flash-warn");
          actionHint = `<span class="pill pill-amber">等待過久，留意連線</span>`;
        } else {
          actionHint = `<span class="muted">正常等待送達</span>`;
        }
      } else if (cmd.status === "pending_execution") {
        undeliveredMs = cmd.deliveredAt - cmd.issuedAt;
        unhandledMs = t - cmd.deliveredAt;
        statusHtml = `<span class="pill pill-amber">尚未處理</span>`;
        const sec = unhandledMs / 1000;
        if (sec >= thresholds.critical) {
          tr.classList.add("row-flash-danger");
          actionHint = `<span class="radio-hint">⚠️ 建議無線電確認現場</span>`;
        } else if (sec >= thresholds.warn) {
          tr.classList.add("row-flash-warn");
          actionHint = `<span class="pill pill-amber">等待過久，留意執行</span>`;
        } else {
          actionHint = `<span class="muted">單位已收到，待狀態符合</span>`;
        }
      } else if (cmd.status === "satisfied" && !cmd.centralConfirmedAt) {
        undeliveredMs = cmd.deliveredAt - cmd.issuedAt;
        unhandledMs = t - cmd.deliveredAt;
        statusHtml = `<span class="pill pill-purple">回報待同步</span>`;
        tr.classList.add("row-flash-warn");
        actionHint = `<span class="muted">單位已更新，待資料回傳</span>`;
      } else if (cmd.status === "satisfied") {
        undeliveredMs = cmd.deliveredAt - cmd.issuedAt;
        unhandledMs = cmd.satisfiedAt - cmd.deliveredAt;
        statusHtml = `<span class="pill pill-green">已符合</span>`;
        actionHint = `<span class="muted">自動比對完成 (v${cmd.version})</span>`;
      }

      tr.innerHTML = `
        <td><strong>${v.id}</strong></td>
        <td><strong>${cmd.text}</strong> <span class="muted">v${cmd.version}</span></td>
        <td>${statusHtml}</td>
        <td>${formatDuration(undeliveredMs)}</td>
        <td>${formatDuration(unhandledMs)}</td>
        <td>${actionHint}</td>
      `;
      monitorBody.appendChild(tr);
    });

    if (!hasMonitorRows) {
      monitorBody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;">目前無進行中的指揮要求，請於下方選擇車輛發布指令。</td></tr>`;
    }

    document.getElementById("selectedVehicleLabel").textContent = `目標：${state.selectedCommanderVehicle}`;

    document.getElementById("commandLogList").innerHTML = state.logs
      .map(
        (l) => `
      <div class="log-item">
        <span><strong>[${l.category}] ${l.vehicleId}</strong> — ${l.note}</span>
        <span class="muted">${l.time}</span>
      </div>`
      )
      .join("");
  }

  // ==================== Rendering: Simplified Driver UI ====================
  function renderTruckPanel() {
    const vid = state.activeTruckVehicle;
    const v = state.vehicles[vid];
    if (!v) return;

    document.getElementById("truckIdTitle").textContent = v.id;
    document.getElementById("truckDutyLabel").textContent = v.dutyState;

    const nextIdx = (DUTY_ORDER.indexOf(v.dutyState) + 1) % DUTY_ORDER.length;
    const arrowEl = document.querySelector("#btnDutyNext .duty-arrow");
    if (arrowEl) {
      arrowEl.textContent = v.dutyState === "勤務結束" ? "↺ 重置" : `▸ ${DUTY_ORDER[nextIdx]}`;
    }

    document.querySelectorAll("#dutyPopover .btn-state-mini").forEach((b) => {
      b.classList.toggle("active", b.dataset.duty === v.dutyState);
    });

    const headerBadge = document.getElementById("truckHeaderBadge");
    if (v.network === "online") {
      headerBadge.className = "pill pill-green";
      headerBadge.textContent = "● 已連線";
    } else if (v.network === "relay") {
      headerBadge.className = "pill pill-blue";
      headerBadge.textContent = "● 中繼連線";
    } else {
      headerBadge.className = "pill pill-red";
      headerBadge.textContent = "● 離線中";
    }

    // Command Banner with 1-tap quick execute
    const banner = document.getElementById("truckCommandBanner");
    const badge = document.getElementById("truckCmdBadge");
    const verEl = document.getElementById("truckCmdVersion");
    const mainEl = document.getElementById("truckCmdMain");
    const quickBtn = document.getElementById("btnCmdQuickExecute");

    banner.className = "command-banner";
    quickBtn.classList.add("hidden");
    const cmd = v.command;

    if (!cmd || cmd.status === "cancelled" || cmd.status === "superseded") {
      banner.classList.add("compact");
      badge.innerHTML = `<span class="pill pill-gray">✓ 目前無待執行指令</span>`;
      verEl.textContent = "";
      mainEl.textContent = "";
    } else if (!cmd.deliveredAt) {
      banner.classList.add("compact");
      badge.innerHTML = `<span class="pill pill-gray">離線中（待連線同步新指令）</span>`;
      verEl.textContent = "";
      mainEl.textContent = "";
    } else if (cmd.status === "pending_execution") {
      banner.classList.add("flash-command");
      badge.innerHTML = `<span class="pill pill-red">⚠️ 指揮官要求</span>`;
      verEl.textContent = `v${cmd.version}`;
      mainEl.textContent = cmd.text;
      quickBtn.classList.remove("hidden");
      quickBtn.textContent = `點此執行並回報：${cmd.text}`;
      quickBtn.dataset.cmdText = cmd.text;
    } else if (cmd.status === "satisfied") {
      banner.classList.add("compact", "satisfied");
      badge.innerHTML = `<span class="pill pill-green">✓ 已符合：${cmd.text}</span>`;
      verEl.textContent = v.pendingReportSync ? "離線待傳" : `v${cmd.version}`;
      mainEl.textContent = "";
    }

    // 2-state big toggles
    document.querySelectorAll("#supplyBtnGroup .btn-big-state").forEach((b) => {
      b.className = "btn-big-state";
      if (b.dataset.supply === "供水中" && v.supplyState === "供水中") {
        b.classList.add("active-supply");
      } else if (
        b.dataset.supply === "已停止供水" &&
        (v.supplyState === "已停止供水" || v.supplyState === "未供水")
      ) {
        b.classList.add("active-stop");
      }
    });

    document.querySelectorAll("#refillBtnGroup .btn-big-state").forEach((b) => {
      b.className = "btn-big-state";
      if (b.dataset.refill === "補水中" && v.refillState === "補水中") {
        b.classList.add("active-refill");
      } else if (
        b.dataset.refill === "已結束補水" &&
        (v.refillState === "已結束補水" || v.refillState === "未補水")
      ) {
        b.classList.add("active-stop");
      }
    });

    // Tank bar + values
    const pct = v.tankCapacity > 0 ? Math.round((v.tankLiters / v.tankCapacity) * 100) : 0;
    const barEl = document.getElementById("truckTankBar");
    barEl.style.width = `${pct}%`;
    barEl.style.backgroundColor = pct < 20 ? "#ef4444" : pct < 50 ? "#f59e0b" : "#22c55e";
    document.getElementById("truckTankPct").textContent = `${pct}%`;
    document.getElementById("stepTankVal").textContent = `${v.tankLiters} L`;
    document.getElementById("tankCapText").textContent = `/ ${v.tankCapacity} L`;
    document.getElementById("stepHoseVal").textContent = `${v.hoseCount} 條`;
    document.getElementById("truckGpsTime").textContent =
      v.gpsLat != null ? `📍 ${v.gpsLat.toFixed(4)}, ${v.gpsLng.toFixed(4)}` : "尚未定位";

    // Debounce hints
    const t = now();
    const buf = debounceBuffers[vid];
    const hoseHint = document.getElementById("hoseDebounceHint");
    const tankHint = document.getElementById("tankDebounceHint");

    if (buf?.hose?.timer) {
      const rem = Math.max(0, Math.ceil((buf.hose.deadline - t) / 1000));
      const sign = buf.hose.delta >= 0 ? `+${buf.hose.delta}` : buf.hose.delta;
      hoseHint.textContent = buf.hose.delta === 0 ? `已回原值 (${rem}s)` : `${rem}s 後傳送 (${sign} 條)`;
    } else {
      hoseHint.textContent = "";
    }

    if (buf?.tank?.timer) {
      const rem = Math.max(0, Math.ceil((buf.tank.deadline - t) / 1000));
      const sign = buf.tank.delta >= 0 ? `+${buf.tank.delta}` : buf.tank.delta;
      tankHint.textContent = buf.tank.delta === 0 ? `已回原值 (${rem}s)` : `${rem}s 後傳送 (${sign} L)`;
    } else {
      tankHint.textContent = "";
    }

    // Water Relay Pickers
    document.getElementById("currentSourceLabel").textContent = v.sourceLabel || "無／自車水箱";
    document.querySelectorAll("#sourceTypeRow .btn-chip").forEach((b) => {
      b.classList.toggle("active", b.dataset.srcType === v.sourceType);
    });

    const detailRow = document.getElementById("sourceDetailRow");
    if (v.sourceType === "hydrant") {
      detailRow.classList.remove("hidden");
      const nearest = [...state.hydrants]
        .map((h) => ({ ...h, dist: haversineMeters(v.gpsLat, v.gpsLng, h.lat, h.lng) }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 4);

      if (nearest.length === 0) {
        detailRow.innerHTML = `<span class="muted">目前無消防栓圖資，請於指揮官地圖載入區域消防栓。</span>`;
      } else {
        detailRow.innerHTML = nearest
          .map(
            (h) => `
          <button class="btn-chip ${v.sourceId === h.id ? "active" : ""}" data-hydrant-id="${h.id}" data-hydrant-label="${h.label}">
            💧 ${h.label} (${h.dist}m)
          </button>`
          )
          .join("");
        detailRow.querySelectorAll("button").forEach((btn) => {
          btn.onclick = () => {
            v.sourceType = "hydrant";
            v.sourceId = btn.dataset.hydrantId;
            v.sourceLabel = btn.dataset.hydrantLabel;
            onVehicleStateChanged(v, "state_change", "進水來源", v.sourceLabel);
          };
        });
      }
    } else if (v.sourceType === "vehicle") {
      detailRow.classList.remove("hidden");
      const others = Object.values(state.vehicles).filter((o) => o.id !== v.id);
      detailRow.innerHTML = others
        .map(
          (o) => `
        <button class="btn-chip ${v.sourceId === o.id ? "active" : ""}" data-src-vid="${o.id}">
          🚒 來自 ${o.id}
        </button>`
        )
        .join("");
      detailRow.querySelectorAll("button").forEach((btn) => {
        btn.onclick = () => {
          v.sourceType = "vehicle";
          v.sourceId = btn.dataset.srcVid;
          v.sourceLabel = btn.dataset.srcVid;
          onVehicleStateChanged(v, "state_change", "進水來源", v.sourceLabel);
        };
      });
    } else {
      detailRow.classList.add("hidden");
      detailRow.innerHTML = "";
    }

    document.getElementById("currentTargetLabel").textContent =
      v.targetType === "fire" ? "🔥 火場攻擊" : `🚒 中繼給 ${v.targetId}`;
    document.querySelectorAll("#targetRow .btn-chip").forEach((b) => {
      if (b.dataset.tgtType === "vehicle" && b.dataset.tgtId === v.id) {
        b.classList.add("hidden");
      } else {
        b.classList.remove("hidden");
      }
      const isActive =
        (v.targetType === "fire" && b.dataset.tgtType === "fire") ||
        (v.targetType === "vehicle" && b.dataset.tgtType === "vehicle" && b.dataset.tgtId === v.targetId);
      b.classList.toggle("active", isActive);
    });

    // Offline queue box (only visible when offline or queued)
    const qBox = document.getElementById("truckQueueBox");
    if (v.network === "offline" || v.outbox.length > 0) {
      qBox.classList.remove("hidden");
      qBox.innerHTML = `
        <span>⚠️ 本機待傳佇列：<strong>${v.outbox.length}</strong> 筆</span>
        <span>${v.network === "offline" ? "離線暫存中，恢復連線後自動同步" : "正在同步..."}</span>
      `;
    } else {
      qBox.classList.add("hidden");
    }

    // Demo drawer active states
    document.querySelectorAll("#truckSelector .truck-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.vid === vid);
    });
    document.querySelectorAll(".net-sim .net-btn").forEach((btn) => {
      btn.className = "net-btn";
      if (btn.dataset.net === v.network) {
        btn.classList.add(
          v.network === "online" ? "active-online" : v.network === "relay" ? "active-relay" : "active-offline"
        );
      }
    });
  }

  function renderAll() {
    renderCommanderPanel();
    renderTruckPanel();
  }

  // ==================== Event Bindings ====================
  document.querySelectorAll(".view-tab").forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll(".view-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      const mode = tab.dataset.mode;
      const ws = document.getElementById("workspace");
      const cmdPanel = document.getElementById("commanderPanel");
      const trkPanel = document.getElementById("truckPanel");

      ws.className = "workspace";
      cmdPanel.style.display = "flex";
      trkPanel.style.display = "flex";

      if (mode === "commander") {
        ws.classList.add("mode-commander");
        trkPanel.style.display = "none";
      } else if (mode === "truck") {
        ws.classList.add("mode-truck");
        cmdPanel.style.display = "none";
      }
      if (map) setTimeout(() => map.invalidateSize(), 150);
    };
  });

  document.querySelectorAll("#districtBar .btn-mini[data-district]").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#districtBar .btn-mini[data-district]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeDistrict = btn.dataset.district;
      const d = DISTRICTS[state.activeDistrict];
      if (map && d) map.setView(d.center, d.zoom);
      loadHydrantsForDistrict(state.activeDistrict, false);
    };
  });

  document.getElementById("btnReloadHydrants").onclick = () => {
    loadHydrantsForDistrict(state.activeDistrict, true);
  };

  document.getElementById("btnSetFireMode").onclick = (e) => {
    state.mapMode = state.mapMode === "set_fire" ? "normal" : "set_fire";
    e.target.classList.toggle("active", state.mapMode === "set_fire");
  };

  document.getElementById("btnPickMapPos").onclick = (e) => {
    state.mapMode = state.mapMode === "pick_truck_pos" ? "normal" : "pick_truck_pos";
    e.target.textContent =
      state.mapMode === "pick_truck_pos"
        ? "⏳ 請點擊左側指揮官地圖設定位置..."
        : "🗺️ 在指揮官地圖點選此車位置（無 GPS 測試用）";
  };

  document.getElementById("btnToggleThreshold").onclick = (e) => {
    fastDemoThresholds = !fastDemoThresholds;
    e.target.textContent = fastDemoThresholds
      ? "警示門檻：Demo 快速 (10s / 20s)"
      : "警示門檻：實務模擬 (60s / 120s)";
    renderCommanderPanel();
  };

  document.getElementById("btnResetDemo").onclick = async () => {
    if (!sb) return;
    Object.values(debounceBuffers).forEach((b) => {
      if (b.hose?.timer) clearTimeout(b.hose.timer);
      if (b.tank?.timer) clearTimeout(b.tank.timer);
    });
    localMeta.outboxes = {};
    localMeta.networkModes = {};
    saveLocalMeta();

    const defaults = [
      {
        vehicle_id: "A-01",
        duty_state: "現場作業中",
        supply_state: "供水中",
        refill_state: "未補水",
        hose_count: 2,
        tank_liters: 900,
        gps_lat: 24.9721,
        gps_lng: 121.4428,
        source_type: "vehicle",
        source_id: "B-02",
        source_label: "B-02",
        target_type: "fire",
        target_id: "火點",
        network_mode: "online",
        last_sync_at: isoNow()
      },
      {
        vehicle_id: "B-02",
        duty_state: "已到場",
        supply_state: "供水中",
        refill_state: "未補水",
        hose_count: 1,
        tank_liters: 3500,
        gps_lat: 24.9736,
        gps_lng: 121.4446,
        source_type: "none",
        source_id: null,
        source_label: "無／自車水箱",
        target_type: "vehicle",
        target_id: "A-01",
        network_mode: "online",
        last_sync_at: isoNow()
      },
      {
        vehicle_id: "C-03",
        duty_state: "現場作業中",
        supply_state: "已停止供水",
        refill_state: "未補水",
        hose_count: 1,
        tank_liters: 1200,
        gps_lat: 24.9712,
        gps_lng: 121.4449,
        source_type: "none",
        source_id: null,
        source_label: "無／自車水箱",
        target_type: "fire",
        target_id: "火點",
        network_mode: "online",
        last_sync_at: isoNow()
      }
    ];

    await sb.from("vehicle_current_state").upsert(defaults);
    await sb
      .from("commands")
      .update({ command_status: "cancelled", cancelled_at: isoNow() })
      .in("command_status", ["pending_delivery", "pending_execution", "satisfied"]);

    await loadFromSupabase();
  };

  document.querySelectorAll(".btn-cmd[data-cmd]").forEach((btn) => {
    btn.onclick = () => issueCommand(state.selectedCommanderVehicle, btn.dataset.cmd);
  });

  document.getElementById("btnCancelCmd").onclick = () => cancelCommand(state.selectedCommanderVehicle);

  document.getElementById("btnAddLog").onclick = async () => {
    const noteEl = document.getElementById("logNote");
    const note = noteEl.value.trim();
    if (!note || !sb) return;
    const category = document.getElementById("logCategory").value;
    const vehicleId = document.getElementById("logVehicle").value;
    noteEl.value = "";
    await sb.from("command_logs").insert({ vehicle_id: vehicleId, category, note });
  };

  // Driver events
  document.getElementById("btnUpdateGps").onclick = updateDriverGps;

  document.getElementById("btnDutyNext").onclick = () => {
    const v = state.vehicles[state.activeTruckVehicle];
    if (!v) return;
    const idx = DUTY_ORDER.indexOf(v.dutyState);
    v.dutyState = DUTY_ORDER[(idx + 1) % DUTY_ORDER.length];
    onVehicleStateChanged(v, "state_change", "勤務狀態", v.dutyState);
  };

  document.getElementById("btnToggleDutyMenu").onclick = () => {
    document.getElementById("dutyPopover").classList.toggle("hidden");
  };

  document.querySelectorAll("#dutyPopover .btn-state-mini").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      v.dutyState = btn.dataset.duty;
      document.getElementById("dutyPopover").classList.add("hidden");
      onVehicleStateChanged(v, "state_change", "勤務狀態", v.dutyState);
    };
  });

  document.getElementById("btnCmdQuickExecute").onclick = (e) => {
    const v = state.vehicles[state.activeTruckVehicle];
    if (!v) return;
    const cmdText = e.target.dataset.cmdText;
    if (cmdText === "開始供水") {
      v.supplyState = "供水中";
      onVehicleStateChanged(v, "state_change", "供水狀態", v.supplyState);
    } else if (cmdText === "停止供水") {
      v.supplyState = "已停止供水";
      onVehicleStateChanged(v, "state_change", "供水狀態", v.supplyState);
    } else if (cmdText === "開始補水") {
      v.refillState = "補水中";
      onVehicleStateChanged(v, "state_change", "補水狀態", v.refillState);
    } else if (cmdText === "結束補水") {
      v.refillState = "已結束補水";
      onVehicleStateChanged(v, "state_change", "補水狀態", v.refillState);
    }
  };

  document.querySelectorAll("#supplyBtnGroup .btn-big-state").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      v.supplyState = btn.dataset.supply;
      onVehicleStateChanged(v, "state_change", "供水狀態", v.supplyState);
    };
  });

  document.querySelectorAll("#refillBtnGroup .btn-big-state").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      v.refillState = btn.dataset.refill;
      onVehicleStateChanged(v, "state_change", "補水狀態", v.refillState);
    };
  });

  document.getElementById("btnHoseMinus").onclick = () => adjustStepper(state.activeTruckVehicle, "hose", -1);
  document.getElementById("btnHosePlus").onclick = () => adjustStepper(state.activeTruckVehicle, "hose", 1);
  document.getElementById("btnTankMinus").onclick = () => adjustStepper(state.activeTruckVehicle, "tank", -50);
  document.getElementById("btnTankPlus").onclick = () => adjustStepper(state.activeTruckVehicle, "tank", 50);

  document.querySelectorAll("#sourceTypeRow .btn-chip").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      const srcType = btn.dataset.srcType;
      v.sourceType = srcType;
      if (srcType === "none") {
        v.sourceId = null;
        v.sourceLabel = "無／自車水箱";
        onVehicleStateChanged(v, "state_change", "進水來源", v.sourceLabel);
      } else {
        renderTruckPanel();
      }
    };
  });

  document.querySelectorAll("#targetRow .btn-chip").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      v.targetType = btn.dataset.tgtType;
      v.targetId = btn.dataset.tgtId;
      onVehicleStateChanged(v, "state_change", "出水去向", v.targetId);
    };
  });

  document.querySelectorAll("#truckSelector .truck-btn").forEach((btn) => {
    btn.onclick = () => {
      state.activeTruckVehicle = btn.dataset.vid;
      renderTruckPanel();
    };
  });

  document.querySelectorAll(".net-sim .net-btn").forEach((btn) => {
    btn.onclick = () => setVehicleNetwork(state.activeTruckVehicle, btn.dataset.net);
  });

  setInterval(() => {
    renderCommanderPanel();
    renderTruckPanel();
  }, 1000);

  // Boot
  (async () => {
    initMap();
    await loadFromSupabase();
    setupRealtime();
    loadHydrantsForDistrict(state.activeDistrict, false);
  })();
})();
