(() => {
  const OUTBOX_STORAGE_KEY = "fireground_mvp_outbox_v1";
  const BOOT_SESSION_ID = `boot-${Math.random().toString(36).slice(2, 10)}`;

  const cfg = window.APP_CONFIG || {};
  const sb =
    window.supabase && cfg.SUPABASE_URL && cfg.SUPABASE_KEY
      ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY)
      : null;

  let fastDemoThresholds = true;
  const getThresholds = () => (fastDemoThresholds ? { warn: 10, critical: 20 } : { warn: 60, critical: 120 });
  const now = () => Date.now();
  const isoNow = () => new Date().toISOString();

  const state = {
    selectedCommanderVehicle: "A-01",
    activeTruckVehicle: "A-01",
    realtimeConnected: false,
    vehicles: {},
    logs: []
  };

  // Local per-vehicle outbox & sequence counters (persisted in localStorage for offline resilience)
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

    (vehRes.data || []).forEach((v) => {
      const s = stateMap[v.id] || {};
      const outbox = localMeta.outboxes[v.id] || [];
      const localNet = localMeta.networkModes[v.id] || s.network_mode || "online";
      state.vehicles[v.id] = {
        id: v.id,
        name: v.name,
        mapPos: { x: Number(v.map_x), y: Number(v.map_y) },
        tankCapacity: v.tank_capacity,
        dutyState: s.duty_state || "待命",
        supplyState: s.supply_state || "未供水",
        refillState: s.refill_state || "未補水",
        hoseCount: s.hose_count ?? 0,
        tankLiters: s.tank_liters ?? 0,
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

    // Check if any online vehicle has an undelivered command waiting
    for (const v of Object.values(state.vehicles)) {
      if (v.network !== "offline" && v.command && v.command.status === "pending_delivery" && !v.command.deliveredAt) {
        await ackCommandDelivery(v);
      }
    }

    renderAll();
  }

  function setupRealtime() {
    if (!sb) return;

    const channel = sb
      .channel("fireground-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "vehicle_current_state" },
        (payload) => {
          const s = payload.new;
          if (!s || !state.vehicles[s.vehicle_id]) return;
          const v = state.vehicles[s.vehicle_id];
          // If this vehicle is currently simulated offline locally, don't overwrite its local unsynced view
          if (v.network === "offline" && v.outbox.length > 0) return;

          v.dutyState = s.duty_state;
          v.supplyState = s.supply_state;
          v.refillState = s.refill_state;
          v.hoseCount = s.hose_count;
          v.tankLiters = s.tank_liters;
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

          // Ignore older versions
          if (v.command && incoming.version < v.command.version) return;

          v.command = incoming;
          renderAll();

          // If this vehicle is online/relay and command just arrived (pending_delivery), send delivery ACK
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
          if (!l) return;
          if (state.logs.some((x) => x.id === l.id)) return;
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

    return channel;
  }

  function updateSyncBadge(text, pillClass) {
    const el = document.getElementById("cmdSyncClock");
    if (!el) return;
    el.textContent = text;
    el.className = `pill ${pillClass}`;
  }

  // ==================== Command Lifecycle (Supabase) ====================
  async function issueCommand(vehicleId, cmdText) {
    if (!sb) return;
    const { data, error } = await sb.rpc("issue_command", {
      p_vehicle_id: vehicleId,
      p_command_state: cmdText
    });

    if (error) {
      console.error("發布命令失敗:", error);
      return;
    }

    const v = state.vehicles[vehicleId];
    if (v && data) {
      v.command = mapDbCommand(data);
      renderAll();
      if (v.network !== "offline") {
        await ackCommandDelivery(v);
      }
    }
  }

  async function ackCommandDelivery(v) {
    if (!sb || !v.command || v.command.deliveredAt || v.command.status === "cancelled") return;
    const tIso = isoNow();
    const satisfied = isStateSatisfied(v, v.command.text);

    const updates = {
      delivered_at: tIso,
      command_status: satisfied ? "satisfied" : "pending_execution",
      satisfied_on_arrival: satisfied,
      satisfied_at: satisfied ? tIso : null,
      central_confirmed_at: satisfied ? tIso : null
    };

    const { data, error } = await sb
      .from("commands")
      .update(updates)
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

    // Local command auto-comparison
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
        tank_liters: v.tankLiters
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

    // 1. Append to event_logs (deduped by event_id)
    await sb.from("event_logs").upsert(evtPacket, { onConflict: "event_id", ignoreDuplicates: true });

    // 2. Update vehicle_current_state
    await sb.from("vehicle_current_state").upsert({
      vehicle_id: v.id,
      duty_state: v.dutyState,
      supply_state: v.supplyState,
      refill_state: v.refillState,
      hose_count: v.hoseCount,
      tank_liters: v.tankLiters,
      network_mode: v.network,
      last_event_id: evtPacket.event_id,
      last_boot_session_id: BOOT_SESSION_ID,
      last_sequence_number: evtPacket.sequence_number,
      last_sync_at: tIso,
      updated_at: tIso
    });

    // 3. Record sync_logs (layered ACK)
    await sb.from("sync_logs").insert({
      event_id: evtPacket.event_id,
      source_vehicle_id: v.id,
      relay_vehicle_id: v.network === "relay" ? "B-02" : null,
      ack_stage: "central_received"
    });

    v.lastSyncAt = now();
    v.pendingReportSync = false;

    // 4. Sync command satisfaction to central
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
      // Flush offline outbox in order
      if (v.outbox.length > 0) {
        const queued = [...v.outbox];
        v.outbox = [];
        localMeta.outboxes[vehicleId] = [];
        saveLocalMeta();
        for (const pkt of queued) {
          await syncVehiclePacketToCentral(v, pkt);
        }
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
      await sb
        .from("vehicle_current_state")
        .update({ network_mode: "offline" })
        .eq("vehicle_id", vehicleId);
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

  // ==================== Rendering: Commander ====================
  function renderCommanderPanel() {
    const t = now();
    const mapEl = document.getElementById("tacticalMap");
    const tbody = document.getElementById("vehicleTableBody");
    const monitorBody = document.getElementById("commandMonitorBody");

    mapEl.querySelectorAll(".map-pin").forEach((el) => el.remove());
    Object.values(state.vehicles).forEach((v) => {
      const pin = document.createElement("button");
      pin.className = `map-pin ${v.id === state.selectedCommanderVehicle ? "selected" : ""} ${v.network === "offline" ? "offline" : ""}`;
      pin.style.left = `${v.mapPos.x}%`;
      pin.style.top = `${v.mapPos.y}%`;
      pin.innerHTML = `${v.id} · ${v.supplyState === "供水中" ? "💧供水" : v.refillState === "補水中" ? "🔄補水" : "⏸待機"}`;
      pin.onclick = () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel();
      };
      mapEl.appendChild(pin);
    });

    tbody.innerHTML = "";
    Object.values(state.vehicles).forEach((v) => {
      const tr = document.createElement("tr");
      tr.className = `vehicle-row ${v.id === state.selectedCommanderVehicle ? "selected" : ""}`;
      tr.onclick = () => {
        state.selectedCommanderVehicle = v.id;
        renderCommanderPanel();
      };

      const netPill =
        v.network === "online"
          ? `<span class="pill pill-green">在線</span>`
          : v.network === "relay"
          ? `<span class="pill pill-blue">中繼</span>`
          : `<span class="pill pill-red">離線</span>`;

      const ageSec = Math.max(0, Math.floor((t - v.lastSyncAt) / 1000));
      const freshness = v.network === "offline" ? "離線" : ageSec > 60 ? `${ageSec}s (留意)` : `${ageSec}s 前`;

      tr.innerHTML = `
        <td><strong>${v.id}</strong></td>
        <td>${v.dutyState}</td>
        <td>${v.supplyState} / ${v.refillState}</td>
        <td>${v.hoseCount} 條</td>
        <td>${v.tankLiters} L</td>
        <td>${netPill}</td>
        <td class="muted">${freshness}</td>
      `;
      tbody.appendChild(tr);
    });

    monitorBody.innerHTML = "";
    const thresholds = getThresholds();
    let hasMonitorRows = false;

    Object.values(state.vehicles).forEach((v) => {
      const cmd = v.command;
      if (!cmd || cmd.status === "cancelled" || cmd.status === "superseded") return;
      hasMonitorRows = true;

      const tr = document.createElement("tr");
      let statusHtml = "";
      let undeliveredMs = null;
      let unhandledMs = null;
      let actionHint = "—";

      if (!cmd.deliveredAt) {
        undeliveredMs = t - cmd.issuedAt;
        statusHtml = `<span class="pill pill-red">尚未接收</span>`;
        const sec = undeliveredMs / 1000;
        if (sec >= thresholds.critical) {
          tr.className = "row-flash-danger";
          actionHint = `<span class="radio-hint">⚠️ 建議無線電確認通訊</span>`;
        } else if (sec >= thresholds.warn) {
          tr.className = "row-flash-warn";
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
          tr.className = "row-flash-danger";
          actionHint = `<span class="radio-hint">⚠️ 建議無線電確認現場</span>`;
        } else if (sec >= thresholds.warn) {
          tr.className = "row-flash-warn";
          actionHint = `<span class="pill pill-amber">等待過久，留意執行</span>`;
        } else {
          actionHint = `<span class="muted">單位已收到，待狀態符合</span>`;
        }
      } else if (cmd.status === "satisfied" && !cmd.centralConfirmedAt) {
        undeliveredMs = cmd.deliveredAt - cmd.issuedAt;
        unhandledMs = t - cmd.deliveredAt;
        statusHtml = `<span class="pill pill-purple">回報待同步</span>`;
        tr.className = "row-flash-warn";
        actionHint = `<span class="muted">單位可能已更新，待資料回傳</span>`;
      } else if (cmd.status === "satisfied") {
        undeliveredMs = cmd.deliveredAt - cmd.issuedAt;
        unhandledMs = cmd.satisfiedAt - cmd.deliveredAt;
        statusHtml = `<span class="pill pill-green">已符合</span>`;
        actionHint = cmd.satisfiedOnArrival
          ? `<span class="muted">送達時狀態已符合 (v${cmd.version})</span>`
          : `<span class="muted">自動比對完成 (v${cmd.version})</span>`;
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

    const logList = document.getElementById("commandLogList");
    logList.innerHTML = state.logs
      .map(
        (l) => `
      <div class="log-item">
        <span><strong>[${l.category}] ${l.vehicleId}</strong> — ${l.note}</span>
        <span class="muted">${l.time}</span>
      </div>`
      )
      .join("");
  }

  // ==================== Rendering: Fire Truck ====================
  function renderTruckPanel() {
    const vid = state.activeTruckVehicle;
    const v = state.vehicles[vid];
    if (!v) return;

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

    const headerBadge = document.getElementById("truckHeaderBadge");
    if (v.network === "online") {
      headerBadge.className = "pill pill-green";
      headerBadge.textContent = `${v.id} 已連線`;
    } else if (v.network === "relay") {
      headerBadge.className = "pill pill-blue";
      headerBadge.textContent = `${v.id} 經 B-02 中繼`;
    } else {
      headerBadge.className = "pill pill-red";
      headerBadge.textContent = `${v.id} 離線中`;
    }

    document.getElementById("truckDutyVal").textContent = v.dutyState;
    document.getElementById("truckWaterStateVal").textContent = `${v.supplyState} ／ ${v.refillState}`;
    document.getElementById("truckHoseVal").textContent = `${v.hoseCount} 條`;
    document.getElementById("truckTankVal").textContent = `${v.tankLiters} L`;
    document.getElementById("truckTankTime").textContent = `最後回報：${formatClock(v.lastSyncAt)}`;
    document.getElementById("stepHoseVal").textContent = `${v.hoseCount} 條`;
    document.getElementById("stepTankVal").textContent = `${v.tankLiters} L`;

    const t = now();
    const buf = debounceBuffers[vid];
    const hoseHint = document.getElementById("hoseDebounceHint");
    const tankHint = document.getElementById("tankDebounceHint");

    if (buf?.hose?.timer) {
      const rem = Math.max(0, Math.ceil((buf.hose.deadline - t) / 1000));
      const sign = buf.hose.delta >= 0 ? `+${buf.hose.delta}` : buf.hose.delta;
      hoseHint.textContent = buf.hose.delta === 0 ? `已回到原值（${rem}s 後取消傳送）` : `將於 ${rem}s 後合併傳送 (${sign} 條)`;
    } else {
      hoseHint.textContent = "";
    }

    if (buf?.tank?.timer) {
      const rem = Math.max(0, Math.ceil((buf.tank.deadline - t) / 1000));
      const sign = buf.tank.delta >= 0 ? `+${buf.tank.delta}` : buf.tank.delta;
      tankHint.textContent = buf.tank.delta === 0 ? `已回到原值（${rem}s 後取消傳送）` : `將於 ${rem}s 後合併傳送 (${sign} L)`;
    } else {
      tankHint.textContent = "";
    }

    const banner = document.getElementById("truckCommandBanner");
    const badge = document.getElementById("truckCmdBadge");
    const verEl = document.getElementById("truckCmdVersion");
    const mainEl = document.getElementById("truckCmdMain");
    const subEl = document.getElementById("truckCmdSub");

    banner.className = "command-banner";
    const cmd = v.command;

    if (!cmd || cmd.status === "cancelled" || cmd.status === "superseded") {
      badge.innerHTML = `<span class="pill pill-gray">目前無待執行指令</span>`;
      verEl.textContent = "";
      mainEl.textContent = "—";
      subEl.textContent = "指揮官發布標準化要求後將顯示於此，不需額外點擊確認收到。";
    } else if (!cmd.deliveredAt) {
      badge.innerHTML = `<span class="pill pill-gray">裝置離線中（尚未收到新指令）</span>`;
      verEl.textContent = "";
      mainEl.textContent = "—";
      subEl.textContent = "待恢復網路或中繼連線後將自動同步指揮要求。";
    } else if (cmd.status === "pending_execution") {
      banner.classList.add("flash-command");
      badge.innerHTML = `<span class="pill pill-red">指揮要求－待執行（閃爍提醒）</span>`;
      verEl.textContent = `v${cmd.version}`;
      mainEl.textContent = cmd.text;
      subEl.textContent = "收到指揮官要求。實際執行後請直接更新下方車輛狀態，系統將自動比對並回報。";
    } else if (cmd.status === "satisfied") {
      banner.classList.add("satisfied");
      badge.innerHTML = `<span class="pill pill-green">已符合指揮要求</span>`;
      verEl.textContent = `v${cmd.version}`;
      mainEl.textContent = `${cmd.text}（已符合）`;
      subEl.textContent = v.pendingReportSync
        ? "目前狀態已符合，但處於離線狀態，待連線後自動回報中央。"
        : "目前狀態已符合要求並自動回報指揮端。";
    }

    document.querySelectorAll("#dutyBtnGroup .btn-state").forEach((b) => {
      b.classList.toggle("active", b.dataset.duty === v.dutyState);
    });
    document.querySelectorAll("#supplyBtnGroup .btn-state").forEach((b) => {
      b.classList.toggle("active", b.dataset.supply === v.supplyState);
    });
    document.querySelectorAll("#refillBtnGroup .btn-state").forEach((b) => {
      b.classList.toggle("active", b.dataset.refill === v.refillState);
    });

    const qBox = document.getElementById("truckQueueBox");
    qBox.innerHTML = `
      <span>本機待傳佇列：<strong>${v.outbox.length}</strong> 筆</span>
      <span class="${v.outbox.length > 0 ? "radio-hint" : "muted"}">
        ${v.outbox.length > 0 ? "離線暫存中，恢復連線後自動同步" : "已與中央資料庫同步"}
      </span>
    `;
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
    };
  });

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
      { vehicle_id: "A-01", duty_state: "現場作業中", supply_state: "供水中", refill_state: "未補水", hose_count: 2, tank_liters: 900, network_mode: "online", last_sync_at: isoNow() },
      { vehicle_id: "B-02", duty_state: "已到場", supply_state: "未供水", refill_state: "未補水", hose_count: 0, tank_liters: 3500, network_mode: "online", last_sync_at: isoNow() },
      { vehicle_id: "C-03", duty_state: "現場作業中", supply_state: "已停止供水", refill_state: "未補水", hose_count: 1, tank_liters: 1200, network_mode: "online", last_sync_at: isoNow() }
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

  document.getElementById("btnCancelCmd").onclick = () => {
    cancelCommand(state.selectedCommanderVehicle);
  };

  document.getElementById("btnAddLog").onclick = async () => {
    const noteEl = document.getElementById("logNote");
    const note = noteEl.value.trim();
    if (!note || !sb) return;

    const category = document.getElementById("logCategory").value;
    const vehicleId = document.getElementById("logVehicle").value;
    noteEl.value = "";

    const { error } = await sb.from("command_logs").insert({
      vehicle_id: vehicleId,
      category,
      note
    });
    if (error) console.error("新增指揮紀錄失敗:", error);
  };

  document.querySelectorAll("#truckSelector .truck-btn").forEach((btn) => {
    btn.onclick = () => {
      state.activeTruckVehicle = btn.dataset.vid;
      renderTruckPanel();
    };
  });

  document.querySelectorAll(".net-sim .net-btn").forEach((btn) => {
    btn.onclick = () => setVehicleNetwork(state.activeTruckVehicle, btn.dataset.net);
  });

  document.querySelectorAll("#dutyBtnGroup .btn-state").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      v.dutyState = btn.dataset.duty;
      onVehicleStateChanged(v, "state_change", "勤務狀態", v.dutyState);
    };
  });

  document.querySelectorAll("#supplyBtnGroup .btn-state").forEach((btn) => {
    btn.onclick = () => {
      const v = state.vehicles[state.activeTruckVehicle];
      if (!v) return;
      v.supplyState = btn.dataset.supply;
      onVehicleStateChanged(v, "state_change", "供水狀態", v.supplyState);
    };
  });

  document.querySelectorAll("#refillBtnGroup .btn-state").forEach((btn) => {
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

  setInterval(() => {
    renderCommanderPanel();
    renderTruckPanel();
  }, 1000);

  // Boot
  (async () => {
    await loadFromSupabase();
    setupRealtime();
  })();
})();
