-- 004：面板上的「重启 / 关机」按钮
--
-- 指令不入别表：直接存在 servers.cmd_state 这一列里，agent 下次上报时
-- 随响应取走，所以这条迁移只管加一列，没有额外的读写开销。
--
-- 执行（已经部署过的库才需要；新部署会在首次请求时自动建好）：
--   wrangler d1 execute cfmon --remote --file=./migrations/004-power.sql

ALTER TABLE servers ADD COLUMN cmd_state TEXT NOT NULL DEFAULT '{}';
