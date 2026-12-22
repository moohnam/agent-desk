import {createRoot} from 'react-dom/client';
import {initializeTheme} from './theme.ts';
import {Collaboration,connect} from './Collaboration.tsx';

initializeTheme();
if(location.hash)sessionStorage.setItem('workspace-session',location.hash.slice(1));
history.replaceState(null,'','/');
createRoot(document.getElementById('root')!).render(
  <Collaboration call={connect(location.origin,sessionStorage.getItem('workspace-session')??'')}/>
);
