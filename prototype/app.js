(() => {
  const OUTBOX_STORAGE_KEY = "fireground_mvp_outbox_v3";
  const HYDRANT_CACHE_KEY = "fireground_hydrants_cache_v2";
  const FIRE_ZONE_KEY = "fireground_fire_zone_v1";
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
    all: { name: "土樹三鶯四區", center: [24.965, 121.402], zoom: 13, bbox: [24.9, 121.32, 25.02, 121.48] }
  };

  const now = () => Date.now();
  const isoNow = () => new Date().toISOString();

  function loadSavedFireZone() {
    try {
      const raw = localStorage.getItem(FIRE_ZONE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.lat === "number" && typeof parsed.lng === "number") return parsed;
      }
    } catch (_) {}
    return { lat: 24.9725, lng: 121.4435 };
  }

  function saveFireZone(pos) {
    try {
      localStorage.setItem(FIRE_ZONE_KEY, JSON.stringify(pos));
    } catch (_) {}
  }

  function loadLocalMeta() {
    try {
      const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { seq: 0, outboxes: {}, networkModes: {} };
  }

  const localMeta = loadLocalMeta();
  const debounceBuffers = {};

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

  function createDefaultVehicles() {
    return {
      "A-01": {
        id: "A-01",
        name: "A-01 主力水箱車",
        tankCapacity: 3000,
        hoseCount: 2,
        tankLiters: 900,
        gpsLat: 24.9721,
        gpsLng: 121.4428,
        sourceType: "vehicle",
        sourceId: "B-02",
        sourceLabel: "B-02",
        targetType: "fire",
        targetId: "火點",
        network: localMeta.networkModes["A-01"] || "online",
        lastSyncAt: now(),
        pendingReportSync: false,
        outbox: localMeta.outboxes["A-01"] || []
      },
      "B-02": {
        id: "B-02",
        name: "B-02 水庫車",
        tankCapacity: 6000,
        hoseCount: 1,
        tankLiters: 3500,
        gpsLat: 24.9736,
        gpsLng: 121.4446,
        sourceType: "none",
        sourceId: null,
        sourceLabel: "無／自車水箱",
        targetType: "vehicle",
        targetId: "A-01",
        network: localMeta.networkModes["B-02"] || "online",
        lastSyncAt: now(),
        pendingReportSync: false,
        outbox: localMeta.outboxes["B-02"] || []
      },
      "C-03": {
        id: "C-03",
        name: "C-03 支援車",
        tankCapacity: 2500,
        hoseCount: 1,
        tankLiters: 1200,
        gpsLat: 24.9712,
        gpsLng: 121.4449,
        sourceType: "none",
        sourceId: null,
        sourceLabel: "無／自車水箱",
        targetType: "fire",
        targetId: "火點",
        network: localMeta.networkModes["C-03"] || "online",
        lastSyncAt: now(),
        pendingReportSync: false,
        outbox: localMeta.outboxes["C-03"] || []
      }
    };
  }

  function loadInitialHydrants() {
    const base = Array.isArray(window.NTPC_HYDRANTS) ? window.NTPC_HYDRANTS : [];
    try {
      const raw = localStorage.getItem(HYDRANT_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw);
        if (Array.isArray(cached) && cached.length > base.length) return cached;
      }
    } catch (_) {}
    return base;
  }

  const state = {
    selectedCommanderVehicle: "A-01",
    activeTruckVehicle: "A-01",
    realtimeConnected: false,
    activeDistrict: "tucheng",
    fireZone: loadSavedFireZone(),
    mapMode: "normal", // 'normal' | 'set_fire' | 'pick_truck_pos'
    vehicles: createDefaultVehicles(),
    allHydrants: loadInitialHydrants(),
    hydrants: [],
    hydrantSourceNote: "準備中...",
    logs: []
  };

  // ==================== Helpers ====================
  function formatClock(ts) {
    if (!ts) return "--";
    const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
    return Number.isNaN(d.getTime()) ? "--" : d.toTimeString().slice(0, 8);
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

  function inBbox(lat, lng, bbox) {
    const [south, west, north, east] = bbox;
    return lat >= south && lat <= north && lng >= west && lng <= east;
  }

  // ==================== Leaflet Map ====================
  let map = null;
  let canvasRenderer = null;
  let hydrantLayer = null;
  let linkLayer = null;
  let truckLayer = null;
  let fireMarker = null;

  function setMapMode(mode) {
    state.mapMode = mode;
    const mapEl = document.getElementById("tacticalMap");
    const fireBtn = document.getElementById("btnSetFireMode");
    const pickBtn = document.getElementById("btnPickMapPos");

    if (mapEl) mapEl.classList.toggle("picking-mode", mode !== "normal");
    if (fireBtn) {
      fireBtn.classList.toggle("active", mode === "set_fire");
      fireBtn.textContent = mode === "set_fire" ? "⏳ 點地圖設火點" : "🔥 移動火點";
    }
    if (pickBtn) {
      pickBtn.textContent =
        mode === "pick_truck_pos"
          ? "⏳ 請點擊左側指揮官地圖設定位置..."
          : "🗺️ 在指揮官地圖點選此車位置（無 GPS 測試用）";
    }
  }

  function initMap() {
    if (!window.L || map) return;
    const d = DISTRICTS[state.activeDistrict];
    map = L.map("tacticalMap", { zoomControl: true }).setView(d.center, d.zoom);
    canvasRenderer = L.canvas({ padding: 0.5 });

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap",
      maxZoom: 19
    }).addTo(map);

    hydrantLayer = L.layerGroup().addTo(map);
    linkLayer = L.layerGroup().addTo(map);
    truckLayer = L.layerGroup().addTo(map);

    fireMarker = L.marker([state.fireZone.lat, state.fireZone.lng], {
      draggable: true,
      zIndexOffset: 900,
      icon: L.divIcon({
        className: "leaflet-truck-marker",
        html: `<div class="fire-pin-badge" title="可直接拖曳移動火點">🔥 火點</div>`,
        iconSize: [0, 0]
      })
    }).addTo(map);

    fireMarker.on("dragend", (e) => {
      const pos = e.target.getLatLng();
      state.fireZone = { lat: Number(pos.lat.toFixed(7)), lng: Number(pos.lng.toFixed(7)) };
      saveFireZone(state.fireZone);
      renderDynamicMapLayers();
    });

    map.on("click", (e) => {
      const { lat, lng } = e.latlng;
      if (state.mapMode === "set_fire") {
        state.fireZone = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
        saveFireZone(state.fireZone);
        setMapMode("normal");
        renderDynamicMapLayers();
      } else if (state.mapMode === "pick_truck_pos") {
        const v = state.vehicles[state.activeTruckVehicle];
        setMapMode("normal");
        if (v) {
          v.gpsLat = Number(lat.toFixed(7));
          v.gpsLng = Number(lng.toFixed(7));
          onVehicleStateChanged(v, "gps_update", "車輛位置", `${v.gpsLat}, ${v.gpsLng}`);
        }
      }
    });
  }

  function renderHydrantLayer() {
    if (!map || !hydrantLayer) return;
    hydrantLayer.clearLayers();

    const usedHydrantIds = new Set(
      Object.values(state.vehicles)
        .filter((v) => v.sourceType === "hydrant" && v.sourceId)
        .map((v) => v.sourceId)
    );

    state.hydrants.forEach((h) => {
      const isUsed = usedHydrantIds.has(h.id);
      const marker = L.circleMarker([h.lat, h.lng], {
        renderer: canvasRenderer,
        radius: isUsed ? 8 : 5,
        color: isUsed ? "#ffffff" : "#06b6d4",
        weight: isUsed ? 2.5 : 1.5,
        fillColor: isUsed ? "#22c55e" : "#06b6d4",
        fillOpacity: isUsed ? 0.95 : 0.8
      });

      marker.on("click", () => {
        const distFire = haversineMeters(h.lat, h.lng, state.fireZone.lat, state.fireZone.lng);
        marker
          .bindPopup(
            `<strong>💧 ${h.label}</strong><br/>型式：${h.hydrantType}${h.diameterMm ? ` (${h.diameterMm}mm)` : ""}<br/>距火點：約 ${distFire} m<br/>來源：${h.source}`
          )
          .openPopup();
      });

      marker.addTo(hydrantLayer);
    });
  }

  function renderDynamicMapLayers() {
    if (!map) return;
    linkLayer.clearLayers();
    truckLayer.clearLayers();

    if (fireMarker) {
      fireMarker.setLatLng([state.fireZone.lat, state.fireZone.lng]);
    }

    const hydrantMap = new Map(state.allHydrants.map((h) => [h.id, h]));

    Object.values(state.vehicles).forEach((v) => {
      if (v.gpsLat == null || v.gpsLng == null) return;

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
          L.polyline(
            [
              [src.gpsLat, src.gpsLng],
              [v.gpsLat, v.gpsLng]
            ],
            { color: "#38bdf8", weight: 4, opacity: 0.92 }
          )
            .bindTooltip(`${src.id} ➔ ${v.id} (中繼供水)`)
            .addTo(linkLayer);
        }
      }

      if (v.targetType === "fire" && v.hoseCount > 0) {
        L.polyline(
          [
            [v.gpsLat, v.gpsLng],
            [state.fireZone.lat, state.fireZone.lng]
          ],
          { color: "#f97316", weight: 4, opacity: 0.88 }
        )
          .bindTooltip(`${v.id} ➔ 火點 (${v.hoseCount} 條水線)`)
          .addTo(linkLayer);
      }
    });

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
            <strong>🚒 ${v.id}</strong>
            <span>${v.tankLiters}L (${pct}%) · ${v.hoseCount}線</span>
          </div>
        `,
        iconSize: [0, 0]
      });

      const m = L.marker([v.gpsLat, v.gpsLng], { icon });
      m.on("click", () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel(false);
      });
      m.addTo(truckLayer);
    });
  }

  // ==================== Real Hydrants (Bundled NTPC + OSM + CSV + Supabase) ====================
  function filterHydrantsForDistrict(districtKey) {
    const d = DISTRICTS[districtKey] || DISTRICTS.tucheng;
    state.hydrants = state.allHydrants.filter((h) => inBbox(h.lat, h.lng, d.bbox));
    state.hydrantSourceNote = `${d.name} ${state.hydrants.length} 支 (OSM公開圖資)`;
    updateHydrantBadge();
    renderHydrantLayer();
    renderTruckPanel();
  }

  async function refreshHydrantsFromNetwork(districtKey) {
    const d = DISTRICTS[districtKey] || DISTRICTS.tucheng;
    const badge = document.getElementById("hydrantCountBadge");
    if (badge) {
      badge.className = "pill pill-blue";
      badge.textContent = `正在更新 ${d.name} 消防栓...`;
    }

    const dbHydrants = [];
    if (sb) {
      try {
        const { data } = await sb.from("hydrants").select("*").limit(2000);
        if (data) {
          data.forEach((row) => {
            dbHydrants.push({
              id: row.id,
              lat: Number(row.lat),
              lng: Number(row.lng),
              hydrantType: row.hydrant_type || "地上式",
              diameterMm: row.diameter_mm || null,
              label: row.address_note || `${row.district}消防栓`,
              source: row.source || "資料庫"
            });
          });
        }
      } catch (_) {}
    }

    const [south, west, north, east] = d.bbox;
    const query = `[out:json][timeout:15];node["emergency"="fire_hydrant"](${south},${west},${north},${east});out body;`;
    let osmHydrants = [];

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);
      const resp = await fetch("https://overpass.openstreetmap.fr/api/interpreter", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal
      });
      clearTimeout(timer);
      if (resp.ok) {
        const json = await resp.json();
        if (Array.isArray(json.elements)) {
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
              label: street ? `${street} (${hydrantType})` : `OSM #${String(el.id).slice(-4)} (${hydrantType})`,
              source: "OSM 真實圖資"
            };
          });
        }
      }
    } catch (_) {}

    if (dbHydrants.length > 0 || osmHydrants.length > 0) {
      const merged = new Map();
      state.allHydrants.forEach((h) => merged.set(h.id, h));
      osmHydrants.forEach((h) => merged.set(h.id, h));
      dbHydrants.forEach((h) => merged.set(h.id, h));
      state.allHydrants = Array.from(merged.values());
      try {
        localStorage.setItem(HYDRANT_CACHE_KEY, JSON.stringify(state.allHydrants));
      } catch (_) {}
    }

    filterHydrantsForDistrict(districtKey);
  }

  function handleCsvImport(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
      const text = e.target.result || "";
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length < 2) return alert("CSV 內容格式不正確");

      const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
      const latIdx = headers.findIndex((h) => ["lat", "latitude", "緯度", "wgs84緯度"].includes(h));
      const lngIdx = headers.findIndex((h) => ["lng", "lon", "longitude", "經度", "wgs84經度"].includes(h));
      const nameIdx = headers.findIndex((h) => ["id", "name", "編號", "address", "地址", "位置"].includes(h));
      const typeIdx = headers.findIndex((h) => ["type", "型式", "樣式"].includes(h));

      if (latIdx === -1 || lngIdx === -1) {
        return alert("找不到經緯度欄位（需包含 lat / lng 或 經度 / 緯度 欄位）");
      }

      const imported = [];
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(",").map((c) => c.trim());
        const lat = parseFloat(cols[latIdx]);
        const lng = parseFloat(cols[lngIdx]);
        if (Number.isNaN(lat) || Number.isNaN(lng)) continue;
        const label = nameIdx >= 0 && cols[nameIdx] ? cols[nameIdx] : `匯入 #${i}`;
        const hType = typeIdx >= 0 && cols[typeIdx] ? cols[typeIdx] : "消防栓";
        imported.push({
          id: `CSV-${i}-${lat.toFixed(5)}`,
          lat,
          lng,
          hydrantType: hType,
          diameterMm: null,
          label: `${label} (${hType})`,
          source: "匯入圖資"
        });
      }

      if (imported.length === 0) return alert("未解析到任何有效經緯度資料");

      const merged = new Map();
      state.allHydrants.forEach((h) => merged.set(h.id, h));
      imported.forEach((h) => merged.set(h.id, h));
      state.allHydrants = Array.from(merged.values());
      try {
        localStorage.setItem(HYDRANT_CACHE_KEY, JSON.stringify(state.allHydrants));
      } catch (_) {}

      filterHydrantsForDistrict(state.activeDistrict);
      alert(`成功匯入 ${imported.length} 支消防栓！`);
    };
    reader.readAsText(file, "UTF-8");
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
    try {
      const [vehRes, stateRes, logRes] = await Promise.all([
        sb.from("vehicles").select("*").order("id"),
        sb.from("vehicle_current_state").select("*"),
        sb.from("command_logs").select("*").order("created_at", { ascending: false }).limit(30)
      ]);

      if (vehRes.error) {
        updateSyncBadge("資料庫連線失敗（使用本機模式）", "pill-amber");
        return;
      }

      const stateMap = {};
      (stateRes.data || []).forEach((s) => {
        stateMap[s.vehicle_id] = s;
      });

      (vehRes.data || []).forEach((v) => {
        const s = stateMap[v.id] || {};
        const cur = state.vehicles[v.id] || {};
        const outbox = localMeta.outboxes[v.id] || cur.outbox || [];
        const localNet = localMeta.networkModes[v.id] || s.network_mode || "online";

        state.vehicles[v.id] = {
          id: v.id,
          name: v.name,
          tankCapacity: v.tank_capacity || cur.tankCapacity || 3000,
          hoseCount: s.hose_count ?? cur.hoseCount ?? 0,
          tankLiters: s.tank_liters ?? cur.tankLiters ?? 0,
          gpsLat: s.gps_lat != null ? Number(s.gps_lat) : cur.gpsLat,
          gpsLng: s.gps_lng != null ? Number(s.gps_lng) : cur.gpsLng,
          sourceType: s.source_type || cur.sourceType || "none",
          sourceId: s.source_id || cur.sourceId || null,
          sourceLabel: s.source_label || cur.sourceLabel || "無／自車水箱",
          targetType: s.target_type || cur.targetType || "fire",
          targetId: s.target_id || cur.targetId || "火點",
          network: localNet,
          lastSyncAt: s.last_sync_at ? new Date(s.last_sync_at).getTime() : now(),
          pendingReportSync: outbox.length > 0,
          outbox
        };
      });

      state.logs = (logRes.data || []).map((l) => ({
        id: l.id,
        time: formatClock(l.created_at),
        category: l.category,
        vehicleId: l.vehicle_id || "全場",
        note: l.note
      }));

      renderAll();
    } catch (err) {
      console.error("Supabase load error:", err);
      updateSyncBadge("離線／本機模式", "pill-amber");
    }
  }

  function setupRealtime() {
    if (!sb) return;
    try {
      sb.channel("fireground-realtime")
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "vehicle_current_state" },
          (payload) => {
            const s = payload.new;
            if (!s || !state.vehicles[s.vehicle_id]) return;
            const v = state.vehicles[s.vehicle_id];
            if (v.network === "offline" && v.outbox.length > 0) return;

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
            renderCommanderPanel(false);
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
    } catch (_) {}
  }

  function updateSyncBadge(text, pillClass) {
    const el = document.getElementById("cmdSyncClock");
    if (!el) return;
    el.textContent = text;
    el.className = `pill ${pillClass}`;
  }

  // ==================== Optimistic State Update + Outbox ====================
  function onVehicleStateChanged(v, eventType, fieldLabel, newValue) {
    const t = now();
    const tIso = new Date(t).toISOString();
    const seq = nextSeq();
    const eventId = `evt-${v.id}-${BOOT_SESSION_ID}-${seq}`;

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

    v.lastSyncAt = t;
    renderAll();
    syncVehiclePacketToCentral(v, evtPacket);
  }

  async function syncVehiclePacketToCentral(v, evtPacket) {
    if (!sb) return;
    const tIso = isoNow();
    try {
      await Promise.all([
        sb.from("event_logs").upsert(evtPacket, { onConflict: "event_id", ignoreDuplicates: true }),
        sb.from("vehicle_current_state").upsert({
          vehicle_id: v.id,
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
        }),
        sb.from("sync_logs").insert({
          event_id: evtPacket.event_id,
          source_vehicle_id: v.id,
          relay_vehicle_id: v.network === "relay" ? "B-02" : null,
          ack_stage: "central_received"
        })
      ]);
      v.lastSyncAt = now();
      v.pendingReportSync = false;
    } catch (e) {
      console.error("Sync error:", e);
    }
  }

  async function setVehicleNetwork(vehicleId, netMode) {
    const v = state.vehicles[vehicleId];
    if (!v) return;
    v.network = netMode;
    localMeta.networkModes[vehicleId] = netMode;
    saveLocalMeta();
    renderAll();

    if (netMode !== "offline" && sb) {
      if (v.outbox.length > 0) {
        const queued = [...v.outbox];
        v.outbox = [];
        localMeta.outboxes[vehicleId] = [];
        saveLocalMeta();
        for (const pkt of queued) await syncVehiclePacketToCentral(v, pkt);
        renderAll();
      } else {
        await sb
          .from("vehicle_current_state")
          .update({ network_mode: netMode, last_sync_at: isoNow() })
          .eq("vehicle_id", vehicleId);
      }
    } else if (netMode === "offline" && sb) {
      await sb.from("vehicle_current_state").update({ network_mode: "offline" }).eq("vehicle_id", vehicleId);
    }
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
        updateTickTextOnly();
      }
    }, 10000);

    renderTruckPanel();
    renderCommanderPanel(true);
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
      (pos) => {
        v.gpsLat = Number(pos.coords.latitude.toFixed(7));
        v.gpsLng = Number(pos.coords.longitude.toFixed(7));
        btn.textContent = "📍 定位完成";
        setTimeout(() => {
          btn.textContent = "📍 定位車位";
        }, 2000);
        if (map) map.setView([v.gpsLat, v.gpsLng], 16);
        onVehicleStateChanged(v, "gps_update", "車輛位置", `${v.gpsLat}, ${v.gpsLng}`);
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

    const chains = [];
    vehicles.forEach((v) => {
      if (v.targetType !== "fire") return;
      const chain = [];
      let cur = v;
      let hasWarn = false;
      const guard = new Set();

      while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        const pct = cur.tankCapacity > 0 ? Math.round((cur.tankLiters / cur.tankCapacity) * 100) : 0;
        if (pct < 20 || cur.network === "offline") hasWarn = true;
        chain.unshift({ label: `🚒 ${cur.id} (${cur.tankLiters}L·${pct}%)` });
        if (cur.sourceType === "hydrant" && cur.sourceLabel) {
          chain.unshift({ label: `💧 ${cur.sourceLabel}` });
          break;
        } else if (cur.sourceType === "vehicle" && cur.sourceId && state.vehicles[cur.sourceId]) {
          cur = state.vehicles[cur.sourceId];
        } else {
          break;
        }
      }

      chain.push({ label: `🔥 ${v.hoseCount} 條水線` });
      chains.push({ chain, hasWarn });
    });

    container.innerHTML = chains
      .map(
        ({ chain, hasWarn }) => `
      <div class="relay-chain-item ${hasWarn ? "warn" : ""}">
        ${chain
          .map((n) => `<span class="relay-node">${n.label}</span>`)
          .join(`<span class="relay-arrow">➔</span>`)}
        ${hasWarn ? `<span class="pill pill-amber">⚠️ 留意低水量／斷線</span>` : ""}
      </div>`
      )
      .join("");
  }

  function renderCommanderPanel(updateMap = true) {
    const t = now();
    if (updateMap) renderDynamicMapLayers();
    renderRelayChains();

    const tbody = document.getElementById("vehicleTableBody");
    tbody.innerHTML = "";
    Object.values(state.vehicles).forEach((v) => {
      const tr = document.createElement("tr");
      tr.className = `vehicle-row ${v.id === state.selectedCommanderVehicle ? "selected" : ""}`;
      tr.onclick = () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel(true);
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
        <td>${v.hoseCount} 條</td>
        <td>
          <div class="mini-bar-wrap">
            <div class="mini-bar-bg"><div class="mini-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
            <span>${v.tankLiters}L (${pct}%)</span>
          </div>
        </td>
        <td class="muted">${srcText} ➔ ${tgtText}</td>
        <td>${netPill} <span class="muted"><span class="age-sec" data-vid="${v.id}">${ageSec}s</span> · ${gpsTag}</span></td>
      `;
      tbody.appendChild(tr);
    });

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
    document.getElementById("truckGpsTime").textContent =
      v.gpsLat != null ? `📍 ${v.gpsLat.toFixed(4)}, ${v.gpsLng.toFixed(4)}` : "尚未定位";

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

    const pct = v.tankCapacity > 0 ? Math.round((v.tankLiters / v.tankCapacity) * 100) : 0;
    const barEl = document.getElementById("truckTankBar");
    barEl.style.width = `${pct}%`;
    barEl.style.backgroundColor = pct < 20 ? "#ef4444" : pct < 50 ? "#f59e0b" : "#22c55e";
    document.getElementById("truckTankPct").textContent = `${pct}%`;
    document.getElementById("stepTankVal").textContent = `${v.tankLiters} L`;
    document.getElementById("tankCapText").textContent = `/ ${v.tankCapacity} L`;
    document.getElementById("stepHoseVal").textContent = `${v.hoseCount} 條`;

    updateTickTextOnly();

    document.getElementById("currentSourceLabel").textContent = v.sourceLabel || "無／自車水箱";
    document.querySelectorAll("#sourceTypeRow .btn-chip").forEach((b) => {
      b.classList.toggle("active", b.dataset.srcType === v.sourceType);
    });

    const detailRow = document.getElementById("sourceDetailRow");
    if (v.sourceType === "hydrant") {
      detailRow.classList.remove("hidden");
      const nearest = [...state.allHydrants]
        .map((h) => ({ ...h, dist: haversineMeters(v.gpsLat, v.gpsLng, h.lat, h.lng) }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 4);

      if (nearest.length === 0) {
        detailRow.innerHTML = `<span class="muted">目前無消防栓圖資。</span>`;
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
            renderHydrantLayer();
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

  function updateTickTextOnly() {
    const t = now();
    document.querySelectorAll(".age-sec").forEach((el) => {
      const v = state.vehicles[el.dataset.vid];
      if (v) el.textContent = `${Math.max(0, Math.floor((t - v.lastSyncAt) / 1000))}s`;
    });

    const buf = debounceBuffers[state.activeTruckVehicle];
    const hoseHint = document.getElementById("hoseDebounceHint");
    const tankHint = document.getElementById("tankDebounceHint");
    if (hoseHint) {
      if (buf?.hose?.timer) {
        const rem = Math.max(0, Math.ceil((buf.hose.deadline - t) / 1000));
        const sign = buf.hose.delta >= 0 ? `+${buf.hose.delta}` : buf.hose.delta;
        hoseHint.textContent = buf.hose.delta === 0 ? `已回原值 (${rem}s)` : `${rem}s 後傳送 (${sign} 條)`;
      } else {
        hoseHint.textContent = "";
      }
    }
    if (tankHint) {
      if (buf?.tank?.timer) {
        const rem = Math.max(0, Math.ceil((buf.tank.deadline - t) / 1000));
        const sign = buf.tank.delta >= 0 ? `+${buf.tank.delta}` : buf.tank.delta;
        tankHint.textContent = buf.tank.delta === 0 ? `已回原值 (${rem}s)` : `${rem}s 後傳送 (${sign} L)`;
      } else {
        tankHint.textContent = "";
      }
    }
  }

  function renderAll() {
    renderCommanderPanel(true);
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
      filterHydrantsForDistrict(state.activeDistrict);
    };
  });

  document.getElementById("btnReloadHydrants").onclick = () => {
    refreshHydrantsFromNetwork(state.activeDistrict);
  };

  document.getElementById("hydrantCsvInput").onchange = (e) => {
    const file = e.target.files?.[0];
    if (file) handleCsvImport(file);
    e.target.value = "";
  };

  document.getElementById("btnSetFireMode").onclick = () => {
    setMapMode(state.mapMode === "set_fire" ? "normal" : "set_fire");
  };

  document.getElementById("btnPickMapPos").onclick = () => {
    setMapMode(state.mapMode === "pick_truck_pos" ? "normal" : "pick_truck_pos");
  };

  document.getElementById("btnResetDemo").onclick = async () => {
    Object.values(debounceBuffers).forEach((b) => {
      if (b.hose?.timer) clearTimeout(b.hose.timer);
      if (b.tank?.timer) clearTimeout(b.tank.timer);
    });
    localMeta.outboxes = {};
    localMeta.networkModes = {};
    saveLocalMeta();
    state.vehicles = createDefaultVehicles();
    renderAll();
    renderHydrantLayer();

    if (sb) {
      const defaults = Object.values(state.vehicles).map((v) => ({
        vehicle_id: v.id,
        hose_count: v.hoseCount,
        tank_liters: v.tankLiters,
        gps_lat: v.gpsLat,
        gps_lng: v.gpsLng,
        source_type: v.sourceType,
        source_id: v.sourceId,
        source_label: v.sourceLabel,
        target_type: v.targetType,
        target_id: v.targetId,
        network_mode: "online",
        last_sync_at: isoNow()
      }));
      await sb.from("vehicle_current_state").upsert(defaults);
    }
  };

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
        renderHydrantLayer();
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

  setInterval(updateTickTextOnly, 1000);

  // Boot synchronously first so driver UI works 100% immediately
  initMap();
  filterHydrantsForDistrict(state.activeDistrict);
  renderAll();

  (async () => {
    await loadFromSupabase();
    setupRealtime();
  })();
})();
