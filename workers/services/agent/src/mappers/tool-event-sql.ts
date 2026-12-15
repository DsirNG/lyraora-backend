import { TOOL_RESULT_EVENTS } from "../services/agent-tool-projection.js";

// SQLite 只能在编译时匹配 0032 的部分索引；此处只展开源码常量，不拼接请求值。
export const toolEventsSql = TOOL_RESULT_EVENTS.map(event => `'${event}'`).join(",");
