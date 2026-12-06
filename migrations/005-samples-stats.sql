-- 005：把完整快照收进 samples 一行，去掉每次上报对 servers 的写入
--
-- 之前每次 agent 上报都要 UPDATE servers（心跳 + 最新指标），
-- 每 60s 还要 INSERT samples 一条历史，等于一台机器一天 ~4320 次写。
-- 改成 samples 一行就是唯一事实源（心跳、指标、静态信息都在一起），
-- 只在采样到点时写一次，一台机器一天降到 ~1440 次（30s 上报 / 60s 采样）。
--
-- 执行（已经部署过的库才需要；新部署首次访问会自动补列）：
--   wrangler d1 execute cfmon --remote --file=./migrations/005-samples-stats.sql

ALTER TABLE samples ADD COLUMN stats TEXT NOT NULL DEFAULT '{}';
