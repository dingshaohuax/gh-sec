import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router'
import { App as AntApp, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { App } from './App'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <ConfigProvider locale={zhCN} theme={{
    token: {
      colorPrimary: '#4b5af0', colorText: '#202942', colorTextSecondary: '#69758c',
      colorBorder: '#dce1eb', borderRadius: 8, fontSize: 14, controlHeight: 36,
      fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    },
    components: {
      Button: { defaultShadow: 'none', primaryShadow: '0 2px 4px #394ad122', fontWeight: 500 },
      Checkbox: { borderRadiusSM: 4 },
      Modal: { borderRadiusLG: 15 },
    },
  }} button={{ autoInsertSpace: false }}>
    <AntApp><HashRouter><App/></HashRouter></AntApp>
  </ConfigProvider>,
)
