// plugin.json 的结构检查：把它赋给「字面量被拓宽的」PluginManifest 类型，让 tsc 抓出
// 缺字段、写错层级、类型不对（如 permissions 写成字符串）这类问题。
// JSON 模块导入会把 `1` / `'secret'` / `true` 拓宽成 number / string / boolean，
// 所以字面量类型（format: 1、kind: 'list' 等）先放宽再比对；键名与必填项仍照查。
import type { PluginManifest } from './index'
import manifest from './plugin.json'

type Widen<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends readonly (infer U)[]
        ? Widen<U>[]
        : T extends object
          ? { [K in keyof T]: Widen<T[K]> }
          : T

const checked: Widen<PluginManifest> = manifest
export default checked
