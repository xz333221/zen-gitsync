// Copyright 2026 xz333221
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import i18n from './locales'
// 样式导入顺序 = 级联优先级（同权重后加载的赢）：
//   1. Tailwind：规则全在 @layer 里（properties/theme/base/utilities），
//      优先级天然低于下面所有无层样式，只当基底重置用，放最前；
//   2. 第三方库：Element Plus 全量 CSS / Vue Flow / file-picker；
//      EP 2.14+ 在 :root 下用 var() 链式定义主题变量，若在项目深色覆盖之后
//      加载会把 [data-theme="dark"] 的覆盖盖回去，所以必须早于项目 scss。
//   3. 项目全局样式：main.css → common / dark / palettes / unified-dialogs ...
// main.css 里有全局基础，也有 Element Plus 覆盖（placeholder 颜色、el-button 等），
// 必须排在 EP 之后，否则同权重会被后加载的 EP 规则盖掉（以前排在最前就是这个坑）。
// 注意：App.vue 在最上面 import，它的样式会按模块图排在本文所有样式之前；
// common.scss 的响应式 .main-header 覆盖目前依赖"后加载"压过 App 里的基础声明，
// 别顺手把 App 的 import 挪到下面。
import './styles/tailwindcss.css'
import 'element-plus/dist/index.css'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import '@vue-flow/controls/dist/style.css'
import 'local-file-picker/dist/file-picker.css'
import './main.css'
import './styles/common.scss'
import './styles/dark-theme.scss'
import './styles/palettes.scss'
import './styles/unified-dialogs.scss'
import './styles/workbench.scss'
import './styles/markdown-renderer.css'
import 'virtual:svg-icons-register'
import { initSvg } from './components/SvgIcon'

const app = createApp(App)
app.use(createPinia())
app.use(i18n)
// 注册全局 SvgIcon 组件
initSvg(app)
app.mount('#app')
