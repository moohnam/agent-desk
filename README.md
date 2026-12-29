# Agent Desk

Agent Desk는 여러 프로젝트에서 실행 중인 AI 코딩 에이전트를 한 화면에서 관리하는 앱입니다. Claude Code, Codex, Antigravity, Pi에 일을 맡기고, 진행 상황을 보고, 승인 요청에 답할 수 있습니다.

내 컴퓨터에서 실행되며 휴대폰과 macOS 앱에서도 열 수 있습니다. 화면 서버를 다시 시작해도 에이전트 작업은 계속됩니다.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/desk-dark.png">
  <img src="docs/screenshots/desk-light.png" alt="프로젝트별 컬럼에서 에이전트 작업과 승인 요청을 보는 화면">
</picture>

## 설치와 실행

### 준비물

- **Node.js 26 이상**: 허브와 러너 실행에 필요합니다(`node -v`로 확인).
- **Claude Code**: `npm install -g @anthropic-ai/claude-code` 설치 후 `claude`를 한 번 실행해 로그인합니다.
- **Codex CLI (선택)**: `npm install -g @openai/codex` 설치 후 `codex login`으로 로그인합니다.
- **Antigravity / Pi (선택)**: 각 CLI를 설치해 사용할 수 있습니다. 로컬 모델(oMLX·LM Studio)을 쓰는 Pi 설정은 [Pi와 로컬 모델 설정](docs/guide/install-and-update.md#pi와-로컬-모델--omlx--lm-studio-선택)을 참고하세요.

### 받아서 빌드하고 실행하기

```sh
git clone https://github.com/moohnam/agent-desk.git
cd agent-desk
npm install
npm run build
npm start
```

브라우저에서 `http://127.0.0.1:17641`을 엽니다.

- 터미널을 닫아도 계속 실행하려면 `scripts/start-all`을 사용합니다.
- 실행한 터미널에서 `Ctrl+C`를 누르면 허브만 종료되고 실행 중인 에이전트 작업은 남습니다. 실행 중인 에이전트 작업까지 모두 끝내려면 `scripts/stop-all`을 실행하세요.

### 첫 작업 보내기

화면을 연 뒤 `i`를 눌러 작성창을 열고 다음처럼 입력해 보냅니다.

```text
@my-app:/작업/폴더 #ask 이 프로젝트를 설명해 줘
```

프로젝트가 등록되고 첫 작업이 시작됩니다. 이후에는 `@my-app`만 입력해 작업을 이어갈 수 있습니다.

### 알아야 할 기본값

- 새 작업은 기본으로 자동 승인(`#auto`)으로 시작합니다. 도구 실행을 직접 확인하려면 `#ask`를 붙이세요.
- 같은 네트워크의 다른 기기에서 열 때는 접속 승인이나 QR 코드가 필요합니다. 이 컴퓨터에서만 쓰려면 `HOST=127.0.0.1 npm start`로 실행하세요.

### 에이전트에게 설치 맡기기

이미 실행 중인 Claude Code나 Codex 세션에 다음처럼 붙여 넣어 설치부터 현재 대화 인계까지 한 번에 맡길 수 있습니다.

> https://github.com/moohnam/agent-desk/blob/main/docs/guide/install-and-update.md 안내대로 Agent Desk를 설치하고 실행해 주세요. 완료하면 설치를 진행한 현재 세션을 Agent Desk로 넘겨주세요. `desk_handoff`의 성공 응답을 확인한 뒤, 제가 기존 터미널 세션을 종료하고 데스크에서 이어가는 방법까지 안내해 주세요.

## 주요 기능

- **여러 컬럼과 화면 보기**: 내 컬럼, 프로젝트별, 작업별, 상태 보드(F1–F4)로 여러 작업을 나눠 봅니다.
- **승인과 질문 모아 보기**: 기다리는 요청을 한곳에서 확인하고 `y`/`n`으로 답합니다.
- **키보드 중심 조작**: `j`/`k`/`h`/`l` 이동, `/` 검색, `r` 답글, `i` 새 작업 등 키보드만으로 빠르게 다룹니다.
- **태그와 메시지 예약**: `#claude`/`#codex`/`#agy`/`#pi`, `#auto`/`#ask`, `#later`/`#now`, `#repeat`로 실행 방식과 예약을 지정합니다.
- **코드뷰와 문서 미리보기**: 스레드에서 바로 수정 파일·커밋·PR diff를 보고, Markdown·HTML·표 그래프·Mermaid 도표를 확인합니다.
- **스킬과 계정 관리**: `#스킬이름`으로 자주 쓰는 지침을 불러오고, 공통 기본 지침과 여러 Claude 계정을 관리합니다.
- **원격 머신과 여러 기기 공유**: 원격 머신에서 작업을 실행하거나 여러 허브가 같은 작업을 함께 보고 조작합니다.
- **터미널·외부 서비스 연동**: 터미널 대화를 데스크로 넘기고, RSS·봇 알림 채널과 Slack·Jira·Confluence 읽기를 연결합니다.

<table>
  <tr>
    <td><img src="docs/screenshots/approval.png" alt="승인 요청과 질문 대기열 화면" width="320"></td>
    <td><img src="docs/screenshots/code.png" alt="스레드에서 코드 변경과 diff를 보는 화면" width="320"></td>
    <td><img src="docs/screenshots/phone.png" alt="휴대폰 화면" width="180"></td>
  </tr>
</table>

## 자세한 문서

| 문서 | 내용 |
| --- | --- |
| [설치와 업데이트](docs/guide/install-and-update.md) | 설치, 업데이트, 데스크톱 앱, 로컬 모델(Pi), 다른 기기 연결 |
| [기본 사용법과 단축키](docs/guide/usage.md) | 기본 흐름, `@`·`#` 문법, 메시지 예약, 단축키 |
| [기능 상세](docs/guide/features.md) | 컬럼·뷰, 검색, 첨부, 스킬, 문서·코드뷰, Claude 계정 프로필 |
| [원격 러너와 여러 허브 공유](docs/guide/remote-and-shared-runners.md) | 원격 러너, 로컬 프로세스 분리, 원본 이관, 여러 허브 공유 |
| [공유 작업공간 시작하기 (실험 기능)](docs/guide/shared-workspace.md) | 독립 Linux 서버 기반 팀 공유 작업공간 |
| [외부 연동과 MCP](docs/guide/integrations.md) | 터미널 연동·인계, 에이전트 간 문의, 읽기 전용 채널, Slack·Jira·Confluence |
| [개발·환경 변수·API 참고](docs/guide/reference.md) | 저장소 구성, 개발·테스트, 환경 변수, API, 성능 측정 |
| [macOS 데스크톱 앱 (`desktop/README.md`)](desktop/README.md) | Tauri v2 데스크톱 앱 빌드와 배포 |
