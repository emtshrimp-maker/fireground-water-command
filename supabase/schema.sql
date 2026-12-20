-- ============================================================================
-- 消防火場水源與車組協同指揮系統 — Supabase (PostgreSQL) 第一階段 MVP Schema
-- 對應規格：docs/SPEC.md
-- ============================================================================

-- 1. 車輛基本資料
CREATE TABLE IF NOT EXISTS vehicles (
  id TEXT PRIMARY KEY,                          -- 例如 'A-01', 'B-02', 'C-03'
  name TEXT NOT NULL,                           -- 例如 'A-01 主力水箱車'
  tank_capacity INTEGER NOT NULL DEFAULT 3000,  -- 水箱最大容量 (L)
  map_x NUMERIC(5, 2) NOT NULL DEFAULT 50.0,    -- 示意地圖 X (%)
  map_y NUMERIC(5, 2) NOT NULL DEFAULT 50.0,    -- 示意地圖 Y (%)
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 車輛目前狀態 (Current State) — 每台車僅一筆最新有效狀態
CREATE TABLE IF NOT EXISTS vehicle_current_state (
  vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
  duty_state TEXT NOT NULL DEFAULT '待命',          -- 待命 | 出勤中 | 已到場 | 現場作業中 | 勤務結束
  supply_state TEXT NOT NULL DEFAULT '未供水',      -- 未供水 | 供水中 | 已停止供水
  refill_state TEXT NOT NULL DEFAULT '未補水',      -- 未補水 | 補水中 | 已結束補水
  hose_count INTEGER NOT NULL DEFAULT 0 CHECK (hose_count >= 0),
  tank_liters INTEGER NOT NULL DEFAULT 0 CHECK (tank_liters >= 0),
  gps_lat NUMERIC(10, 7),
  gps_lng NUMERIC(10, 7),
  source_type TEXT NOT NULL DEFAULT 'none',       -- none | hydrant | vehicle
  source_id TEXT,                                 -- 消防栓 ID 或 友車 ID
  source_label TEXT,                              -- 顯示名稱（如 消防栓 #12 或 B-02）
  target_type TEXT NOT NULL DEFAULT 'fire',       -- fire | vehicle
  target_id TEXT,                                 -- '火點' 或 友車 ID
  network_mode TEXT NOT NULL DEFAULT 'online',     -- online | relay | offline
  last_event_id TEXT,
  last_boot_session_id TEXT,
  last_sequence_number BIGINT NOT NULL DEFAULT 0,
  last_sync_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. 指揮命令 (Command & Command Status)
CREATE TABLE IF NOT EXISTS commands (
  id BIGSERIAL PRIMARY KEY,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,                       -- 該車輛遞增命令版本號，防舊指令覆蓋
  command_state TEXT NOT NULL,                    -- 開始供水 | 停止供水 | 開始補水 | 結束補水
  command_status TEXT NOT NULL DEFAULT 'pending_delivery',
    -- pending_delivery | pending_execution | satisfied | cancelled | superseded
  satisfied_on_arrival BOOLEAN NOT NULL DEFAULT FALSE,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,                       -- 單位端實際收到命令時間
  satisfied_at TIMESTAMPTZ,                       -- 單位端狀態符合時間
  central_confirmed_at TIMESTAMPTZ,               -- 中央取得符合回報時間
  cancelled_at TIMESTAMPTZ,
  UNIQUE (vehicle_id, version)
);

CREATE INDEX IF NOT EXISTS idx_commands_vehicle_active
  ON commands (vehicle_id, version DESC);

-- 4. 歷史事件紀錄 (Event Log) — 只增不改，透過 event_id 去重
CREATE TABLE IF NOT EXISTS event_logs (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,                  -- 裝置端產生之唯一識別碼 (UUID)，防止重複封包
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  device_id TEXT,
  boot_session_id TEXT,
  sequence_number BIGINT,
  event_type TEXT NOT NULL,                       -- state_change | stepper_batch | command_ack | relay
  source_type TEXT NOT NULL DEFAULT 'truck_app',  -- truck_app | commander_app | relay
  payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  event_timestamp TIMESTAMPTZ NOT NULL,           -- 裝置操作發生時間
  received_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(), -- 中央接收時間
  sync_status TEXT NOT NULL DEFAULT 'synced'
);

CREATE INDEX IF NOT EXISTS idx_event_logs_vehicle_time
  ON event_logs (vehicle_id, received_timestamp DESC);

-- 5. 指揮紀錄 (Command Log) — 例外狀況，與車輛目前狀態分離
CREATE TABLE IF NOT EXISTS command_logs (
  id BIGSERIAL PRIMARY KEY,
  vehicle_id TEXT,                                -- 可為特定車輛或 '全場'
  category TEXT NOT NULL,                         -- 供水異常 | 車輛異常 | 人員狀況 | 現場危險 | 戰術調整 | 其他紀錄
  note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. 傳輸與中繼同步紀錄 (Store-and-Forward / 分層 ACK)
CREATE TABLE IF NOT EXISTS sync_logs (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL,
  source_vehicle_id TEXT NOT NULL,
  relay_vehicle_id TEXT,                          -- 若經由其他車轉送則填寫該車 ID
  ack_stage TEXT NOT NULL DEFAULT 'central_received',
    -- local_saved | relay_received | central_received | commander_synced
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. 消防栓圖資 (新北市土城、樹林、三峽、鶯歌等地區真實點位 / 官方匯入)
CREATE TABLE IF NOT EXISTS hydrants (
  id TEXT PRIMARY KEY,
  district TEXT NOT NULL DEFAULT '土城區',
  hydrant_type TEXT DEFAULT '地上式',             -- 地上式 | 地下式
  diameter_mm INTEGER,
  lat NUMERIC(10, 7) NOT NULL,
  lng NUMERIC(10, 7) NOT NULL,
  address_note TEXT,
  source TEXT NOT NULL DEFAULT 'osm',             -- osm | official | manual
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 若既有資料表已存在，補齊新欄位（可重複執行不報錯）
ALTER TABLE vehicle_current_state ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'none';
ALTER TABLE vehicle_current_state ADD COLUMN IF NOT EXISTS source_id TEXT;
ALTER TABLE vehicle_current_state ADD COLUMN IF NOT EXISTS source_label TEXT;
ALTER TABLE vehicle_current_state ADD COLUMN IF NOT EXISTS target_type TEXT NOT NULL DEFAULT 'fire';
ALTER TABLE vehicle_current_state ADD COLUMN IF NOT EXISTS target_id TEXT;

-- ============================================================================
-- RPC 函式：安全發布新命令（自動將舊有效命令標記為 superseded 並遞增 version）
-- ============================================================================
CREATE OR REPLACE FUNCTION issue_command(
  p_vehicle_id TEXT,
  p_command_state TEXT
)
RETURNS commands
LANGUAGE plpgsql
AS $$
DECLARE
  v_next_version INTEGER;
  v_new_cmd commands;
BEGIN
  -- 將該車尚未結束的舊命令標記為 superseded
  UPDATE commands
  SET command_status = 'superseded'
  WHERE vehicle_id = p_vehicle_id
    AND command_status IN ('pending_delivery', 'pending_execution');

  -- 取得下一個版本號
  SELECT COALESCE(MAX(version), 0) + 1
  INTO v_next_version
  FROM commands
  WHERE vehicle_id = p_vehicle_id;

  -- 建立新命令
  INSERT INTO commands (vehicle_id, version, command_state, command_status)
  VALUES (p_vehicle_id, v_next_version, p_command_state, 'pending_delivery')
  RETURNING * INTO v_new_cmd;

  RETURN v_new_cmd;
END;
$$;

-- ============================================================================
-- 啟用 Supabase Realtime 即時訂閱（若已加入則略過）
-- ============================================================================
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['vehicle_current_state', 'commands', 'command_logs'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE %I', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- MVP 測試階段權限設定 (RLS)
-- 注意：正式上線前應改為依 Auth 角色控管，MVP 開發測試先開放 anon 讀寫
-- ============================================================================
ALTER TABLE vehicles ENABLE ROW LEVEL SECURITY;
ALTER TABLE vehicle_current_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE command_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE hydrants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "mvp_all_vehicles" ON vehicles;
DROP POLICY IF EXISTS "mvp_all_vehicle_state" ON vehicle_current_state;
DROP POLICY IF EXISTS "mvp_all_commands" ON commands;
DROP POLICY IF EXISTS "mvp_all_event_logs" ON event_logs;
DROP POLICY IF EXISTS "mvp_all_command_logs" ON command_logs;
DROP POLICY IF EXISTS "mvp_all_sync_logs" ON sync_logs;
DROP POLICY IF EXISTS "mvp_all_hydrants" ON hydrants;

CREATE POLICY "mvp_all_vehicles" ON vehicles FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "mvp_all_vehicle_state" ON vehicle_current_state FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "mvp_all_commands" ON commands FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "mvp_all_event_logs" ON event_logs FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "mvp_all_command_logs" ON command_logs FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "mvp_all_sync_logs" ON sync_logs FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "mvp_all_hydrants" ON hydrants FOR ALL USING (true) WITH CHECK (true);

-- ============================================================================
-- 初始示範資料 (對應目前原型 3 輛測試車)
-- ============================================================================
INSERT INTO vehicles (id, name, tank_capacity, map_x, map_y) VALUES
  ('A-01', 'A-01 主力水箱車', 3000, 24.0, 66.0),
  ('B-02', 'B-02 水庫車', 6000, 74.0, 30.0),
  ('C-03', 'C-03 支援車', 2500, 70.0, 74.0)
ON CONFLICT (id) DO NOTHING;

INSERT INTO vehicle_current_state (vehicle_id, duty_state, supply_state, refill_state, hose_count, tank_liters, gps_lat, gps_lng, source_type, source_id, source_label, target_type, target_id) VALUES
  ('A-01', '現場作業中', '供水中', '未補水', 2, 900, 24.9721000, 121.4428000, 'vehicle', 'B-02', 'B-02', 'fire', '火點'),
  ('B-02', '已到場', '供水中', '未補水', 1, 3500, 24.9736000, 121.4446000, 'hydrant', 'OSM-SAMPLE-1', '土城消防栓', 'vehicle', 'A-01'),
  ('C-03', '現場作業中', '已停止供水', '未補水', 1, 1200, 24.9712000, 121.4449000, 'none', NULL, NULL, 'fire', '火點')
ON CONFLICT (vehicle_id) DO NOTHING;
