#!/usr/bin/env python3
"""A fake car on standard ROS 2 topics, for testing ur_pit_bridge / ur_pit_board without a stack:
odometry 50 Hz, ackermann command 50 Hz, 2D scan 40 Hz, Mid-360-like PointCloud2 10 Hz (20 000
points), latched map, a local path 10 Hz, a marker array 5 Hz, state text 10 Hz, metrics 20 Hz,
/tf_static base_link->laser and /tf odom->base_link 50 Hz."""
import json, math, struct, time
import rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
from builtin_interfaces.msg import Time
from nav_msgs.msg import Odometry, OccupancyGrid, Path
from geometry_msgs.msg import PoseStamped, TransformStamped, Point
from sensor_msgs.msg import LaserScan, PointCloud2, PointField
from ackermann_msgs.msg import AckermannDriveStamped
from std_msgs.msg import String
from tf2_msgs.msg import TFMessage
from visualization_msgs.msg import Marker, MarkerArray

rclpy.init()
n = rclpy.create_node("fake_car")
n.declare_parameter("speed_scale", 1.0)
n.declare_parameter("l1_gain", 0.8)
latched = QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL)
P = lambda t, ty, q=10: n.create_publisher(ty, t, q)
odom, cmd, scan, cloud = P("/odom", Odometry), P("/drive", AckermannDriveStamped), P("/scan", LaserScan), P("/livox/lidar", PointCloud2)
mp, path, marks, state, metrics = P("/map", OccupancyGrid, latched), P("/local_path", Path), P("/obstacles_markers", MarkerArray), P("/stack/state", String), P("/ur_pit/metrics", String)
tfs, tf = n.create_publisher(TFMessage, "/tf_static", latched), P("/tf", TFMessage)

def stamp():
    t = time.time(); return Time(sec=int(t), nanosec=int((t % 1) * 1e9))

g = OccupancyGrid(); g.header.frame_id = "map"; g.info.resolution = 0.05; g.info.width = 200; g.info.height = 100
g.info.origin.position.x = -5.0; g.data = [100 if (x in (0, 199) or y in (0, 99)) else 0 for y in range(100) for x in range(200)]
mp.publish(g)
ts = TransformStamped(); ts.header.frame_id = "base_link"; ts.child_frame_id = "laser"; ts.transform.translation.x = 0.27; ts.transform.rotation.w = 1.0
tfs.publish(TFMessage(transforms=[ts]))
fields = [PointField(name=k, offset=4 * i, datatype=7, count=1) for i, k in enumerate("x y z intensity".split())]
pts = b"".join(struct.pack("<4f", 3 * math.cos(i * 0.01), 3 * math.sin(i * 0.01), (i % 40) * 0.01 - 0.2, i % 256) for i in range(20000))
k = 0
t0 = time.time()
while rclpy.ok():
    t = time.time() - t0; k += 1
    o = Odometry(); o.header.stamp = stamp(); o.header.frame_id = "map"
    o.pose.pose.position.x = 3 * math.cos(t * 0.5); o.pose.pose.position.y = 3 * math.sin(t * 0.5)
    o.pose.pose.orientation.z = math.sin((t * 0.5 + math.pi / 2) / 2); o.pose.pose.orientation.w = math.cos((t * 0.5 + math.pi / 2) / 2)
    o.twist.twist.linear.x = 1.5; o.twist.twist.angular.z = 0.5
    odom.publish(o)
    c = AckermannDriveStamped(); c.drive.speed = 1.5; c.drive.steering_angle = 0.15; cmd.publish(c)
    tt = TransformStamped(); tt.header.stamp = stamp(); tt.header.frame_id = "odom"; tt.child_frame_id = "base_link"; tt.transform.rotation.w = 1.0
    tf.publish(TFMessage(transforms=[tt]))
    if k % 5 == 0:
        s = LaserScan(); s.header.stamp = stamp(); s.header.frame_id = "laser"; s.angle_min = -2.35; s.angle_increment = 4.7 / 1080
        s.range_min = 0.05; s.range_max = 30.0; s.ranges = [2.0 + 0.5 * math.sin(i * 0.02) for i in range(1081)]; scan.publish(s)
        st = String(); st.data = "GB_TRACK"; state.publish(st)
        p = Path(); p.header.frame_id = "map"
        for i in range(30):
            ps = PoseStamped(); ps.pose.position.x = o.pose.pose.position.x + 0.1 * i; ps.pose.position.y = o.pose.pose.position.y; p.poses.append(ps)
        path.publish(p)
    if k % 5 == 2:
        m = String(); m.data = json.dumps({"car": "ego", "values": {"lateral_err": 0.05 * math.sin(t), "speed_cmd": 1.5}}); metrics.publish(m)
    if k % 10 == 0:
        mk = Marker(); mk.header.frame_id = "map"; mk.ns = "obs"; mk.type = 3; mk.pose.position.x = 1.0; mk.scale.x = 0.4; mk.color.r = 1.0; mk.color.a = 1.0
        marks.publish(MarkerArray(markers=[mk]))
    if k % 5 == 1 and k % 2 == 1:
        pc = PointCloud2(); pc.header.stamp = stamp(); pc.header.frame_id = "livox_frame"; pc.height = 1; pc.width = 20000
        pc.fields = fields; pc.point_step = 16; pc.row_step = 16 * 20000; pc.is_dense = True; pc.data = pts; cloud.publish(pc)
    rclpy.spin_once(n, timeout_sec=0.0)
    time.sleep(max(0.0, k * 0.02 - (time.time() - t0)))
