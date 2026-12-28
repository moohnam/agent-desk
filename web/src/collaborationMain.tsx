import {createRoot} from 'react-dom/client';
import {initializeTheme} from './theme.ts';
import {Collaboration,connect} from './Collaboration.tsx';

initializeTheme();
if(location.hash)sessionStorage.setItem('workspace-session',location.hash.slice(1));
history.replaceState(null,'','/');
const secret=sessionStorage.getItem('workspace-session');
createRoot(document.getElementById('root')!).render(
  secret?<Collaboration call={connect(location.origin,secret)}/>
    :<p role="status">명령줄 러너의 화면입니다. 러너가 출력한 주소를 그대로 여세요. 데스크에서는 공유 스레드가 일반 컬럼에 함께 보입니다.</p>
);
