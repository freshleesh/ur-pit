# ROS 2 스택을 ur-pit에 붙이기

[English](CONNECT.md)

ur-pit은 차에서 스택 옆에 돌며, 노트북 브라우저에서 RViz와 rqt를 대신합니다. **표준 ROS 2 토픽**을 읽기 때문에
스택은 바꿀 것이 없습니다.

## 1. 차에 설치

```bash
tar xzf ur-pit-<버전>.tar.gz && ./ur-pit-<버전>/install.sh      # -> ~/ur-pit/bin, ~/ur-pit/web
```

묶음은 `ros/build.sh` 다음 `ros/package.sh`로 직접 만들 수 있습니다(`UR_PIT_EXTRA_MSGS="your_msgs"`를 주면 검사 화면이
스택 고유 메시지도 읽습니다).

## 2. 설정 쓰기 (ur-pit.yaml)

스택을 켜고, 아무 설정으로 보드를 띄운 뒤, 돌고 있는 그래프에서 초안을 받습니다.

```bash
ur-pit init --board <차> > ur-pit.yaml      # 노드마다 모듈 하나, 그 토픽, 브리지 토픽 추측
```

`launch:`(켜는 명령)과 `requires:`(필요한 토픽)를 채웁니다. 가장 작은 설정:

```yaml
board: mycar
mode: real
motion_topic: /drive                     # 차를 움직이는 명령 (E-STOP이 여기에 0을 보냄)
layers: [{id: low_level, name: Low-level}, {id: control, name: Control}]
modules:
  - id: lidar
    layer: low_level
    launch: [ros2, launch, my_bringup, lidar.launch.py]
    provides: [{topic: /scan, type: sensor_msgs/msg/LaserScan, hz: 40}]
  - id: controller
    layer: control
    launch: [ros2, run, my_control, controller]
    requires: [/scan]
    provides: [{topic: /drive, type: ackermann_msgs/msg/AckermannDriveStamped, hz: 50}]
bridge:
  topics: {ego_odom: /odom, scan: /scan, map: /map}
```

파일을 고치고 다시 읽기(`POST /api/reload`)를 하면 돌고 있는 모듈은 그대로 둡니다.

## 3. 스택이 내보내면 좋은 것 (모두 선택)

| 보이는 것 | 내보낼 것 |
|---|---|
| 차 | `nav_msgs/Odometry` (`bridge.topics.ego_odom`) |
| 레이스라인 | `nav_msgs/Path` latched, `position.z` = 목표 속도 |
| 상태 글 | `std_msgs/String` (`state_text`) |
| 그래프 | `std_msgs/String` JSON `{"car": "ego", "values": {"이름": 숫자}}` (`metrics_json`) |
| 이벤트 | `std_msgs/String`, 글 또는 JSON `{"kind", "text", "value"}` (`events_text`) |
| 경로, 장애물 | 아무 `nav_msgs/Path` / `visualization_msgs/MarkerArray` (`overlay_paths`, `overlay_markers`) |

고유 메시지 타입은 작은 어댑터로 표준 메시지로 다시 내보내거나(racestack: `ur_pit_adapter`), 그 메시지를 넣어
보드를 빌드합니다(`UR_PIT_EXTRA_MSGS`).

## 4. 브라우저에서

`https://<차>/` (노트북마다 한 번: [ACCESS.ko.md](ACCESS.ko.md)).

| 탭 | 대신하는 것 |
|---|---|
| RACE: 지도, 스캔, 점구름, **+ Display**(아무 Path / Pose / Odometry / LaserScan / Marker 토픽), TF, Goal, Waypoints, Measure, Initial Pose | RViz |
| ROS: Topics(목록, 실시간 메시지, 주기, 대역폭, 나이), Plot, Logs(`/rosout`), Diagnostics, Params(+ 프리셋), Nodes & services, TF tree, Camera, Bags | rqt, rqt_tf_tree, `ros2 topic/param/service/bag` |
| CONTROL BOARD: 모듈 켜기·끄기, 의존 관계, 슬롯(어느 라이다 등), E-STOP | launch 파일 손으로 |
| TERMINAL | ssh |

모든 화면은 열려 있는 동안만 차에서 구독하고, 바꾸는 일은 로그인이 필요합니다(파라미터는 차가 멈췄을 때만, 설정에서
`allow_while_moving`으로 표시한 것은 예외).
