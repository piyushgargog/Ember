import { render } from 'solid-js/web'
import './index.css'
import App from './App'
import { CrashBoundary, installGlobalHandlers } from './components/Crash'

installGlobalHandlers()
render(() => <CrashBoundary><App /></CrashBoundary>, document.getElementById('root')!)
