<!-- ur-header:start -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unicorn-racing/.github/main/profile/assets/logo-dark.png">
    <img src="https://raw.githubusercontent.com/unicorn-racing/.github/main/profile/assets/logo-light.png" alt="UNICORN Racing" width="150">
  </picture>
</p>

<h1 align="center">ur-pit</h1>

<p align="center"><b>ROS 2 레이싱카의 피트를 브라우저로: RViz와 rqt 대신, WiFi 너머, 비밀번호로</b></p>

<p align="center">
  <img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-2ED47A?style=flat-square">
  <img alt="Rust: stable" src="https://img.shields.io/badge/Rust-stable-B7410E?style=flat-square&logo=rust&logoColor=white">
  <img alt="ROS 2: Jazzy" src="https://img.shields.io/badge/ROS%202-Jazzy-22314E?style=flat-square&logo=ros&logoColor=white">
  <img alt="web: React" src="https://img.shields.io/badge/web-React-6E8BFF?style=flat-square">
  <img alt="standard messages only" src="https://img.shields.io/badge/messages-standard%20ROS%202-2ED47A?style=flat-square">
</p>

<p align="center"><a href="README.md">English</a> · <b>한국어</b></p>

<p align="center"><sub><a href="https://github.com/unicorn-racing/ur-racestack">ur-racestack</a> · <b>ur-pit</b> · <a href="https://github.com/unicorn-racing/lidar2d-slam">lidar2d-slam</a> · <a href="https://github.com/unicorn-racing/sim-isaac">sim-isaac</a> · <a href="https://github.com/unicorn-racing/sim-assets">sim-assets</a> · <a href="https://github.com/unicorn-racing/sim2real">sim2real</a> · <a href="https://github.com/unicorn-racing/docs">docs</a></sub></p>

<p align="center">
  <img src="docs/img/v2-race.png" alt="ur-pit RACE tab: the SLAM map and the raceline coloured by speed" width="100%">
</p>

<p align="center"><sub>차(unicorn3)의 RACE 탭: SLAM 지도와 목표 속도로 색칠한 레이스라인</sub></p>

<table>
<tr>
<td width="33%" valign="top">

**🧰 브라우저 속 RViz와 rqt**<br>
지도, 스캔, 아무 Path/Marker/Pose 토픽, TF 트리, 토픽, 그래프, 로그, 진단, 파라미터와 프리셋, 서비스, 카메라, bag, 터미널.

</td>
<td width="33%" valign="top">

**🎛️ 컨트롤 보드**<br>
스택의 모듈 켜고 끄기, 의존 관계, 센서 고르기, 지도 도구, E-STOP, 경기 잠금.

</td>
<td width="33%" valign="top">

**🔒 켜 둬도 안전**<br>
비밀번호 로그인, HTTPS, 몇 kB/s. 보기만 해서는 차에 영향이 없고, 바꾸려면 로그인과 정지가 필요.

</td>
</tr>
</table>

<!-- ur-header:end -->

ur-pit은 차에서 ROS 2 스택 옆에 돌며 노트북에 피트 화면을 줍니다. **표준 ROS 2 메시지**만 읽어서, 어떤 스택이든 설정 파일
하나(`ur-pit.yaml`)로 붙습니다. 스택은 바꿀 것이 없습니다.

| 부분 | 무엇 |
|---|---|
| `ros/` | ROS 2 노드 둘: `ur_pit_board`(모듈, ROS 창, 웹 서버), `ur_pit_bridge`(텔레메트리, 기록) |
| `web/` | 브라우저 화면(React) |
| `ur-control-board/` | 보드의 로직(ROS 없음): 설정, 프로세스 관리, 로그인, API |
| `ur-telemetry/` | 텔레메트리 메시지, 프레이밍, `.urtel` 기록, 서버와 클라이언트 |
| `ur-pit-cli/` | `ur-pit login`, `ur-pit init`(돌고 있는 그래프에서 설정 초안), `password set` |
| `ur-pitwall/` | 이전의 네이티브 뷰어(egui), `.urtel` 재생용 |

![ROS 탭: IMU 값 그래프](docs/img/v2-ros-plot.png)

## 설치와 실행

### 에이전트로

```text
Clone https://github.com/unicorn-racing/ur-pit, read README.md and docs/CONNECT.md, build the ROS 2 nodes and the
web viewer (ros/build.sh, web: npm ci && npm run build), pack them with ros/package.sh and tell me how to install
the package on my car. Ask before installing anything on the car.
```

### 직접

```bash
ros/build.sh                                  # Docker에서 ROS 2 노드 -> ros/target/release
(cd web && npm ci && npm run build)           # 웹 화면 -> web/dist
ros/package.sh                                # dist/ur-pit-<버전>.tar.gz
# 차에서:
tar xzf ur-pit-<버전>.tar.gz && ./ur-pit-<버전>/install.sh
```

그다음 스택에 맞는 `ur-pit.yaml`을 쓰고 보드를 띄웁니다: [docs/CONNECT.ko.md](docs/CONNECT.ko.md). 비밀번호, HTTPS, 노트북의
인증서: [docs/ACCESS.ko.md](docs/ACCESS.ko.md). 설계: [docs/DESIGN_V2.md](docs/DESIGN_V2.md). UNICORN Racing 차에서는
`ur up`으로 켭니다(ur-racestack `cars/unicorn3/`).

## 라이선스

코드는 MIT(`LICENSE`), Copyright (c) 2026 UNICORN Racing (HMCLab, UNIST). `assets/fonts/`의 글꼴은 SIL Open Font
License(옆의 `OFL-*.txt`).
