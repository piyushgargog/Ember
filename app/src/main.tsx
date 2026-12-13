import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { CrashBoundary, installGlobalHandlers } from './components/Crash'

installGlobalHandlers()
createRoot(document.getElementById('root')!).render(<StrictMode><CrashBoundary><App /></CrashBoundary></StrictMode>)
