# Sensor temperature capability matrix

## Scope and firmware version

This matrix uses PX4-Autopilot **v1.17.0** as its primary driver-source baseline. The ICM-42688-P FIFO publication gate was additionally checked in **v1.14.3, v1.15.4, v1.16.0, and v1.17.0** and is identical in those tags. The current board test output identifies PX4 but does not include a retained `ver all` firmware-version string, so the tested board's exact firmware tag remains unverified; this is not a claim that it ran exactly v1.17.0.

## PX4 v1.17.0 driver audit

| Sensor / PX4 topic | Internal temperature channel | Driver evidence | How the tester treats temperature |
|---|---|---|---|
| BMI088 accelerometer / `sensor_accel` | Yes | `BMI088_Accelerometer::UpdateTemperature()` reads TEMP_MSB/TEMP_LSB and publishes via `_px4_accel.set_temperature()`; scheduled about once per second. | Temperature is a separate auxiliary sub-check. It is not part of required x/y/z validity. |
| BMI088 gyroscope / `sensor_gyro` | No in this driver | `BMI088_Gyroscope.cpp` contains no temperature read or `set_temperature()` call. | Do not judge this gyro from a temperature field; NaN is not a gyro failure. |
| ICM-42688-P accelerometer + gyroscope | Yes | `ICM42688P::ProcessTemperature()` decodes FIFO temperature and publishes the same converted value to both accel and gyro. `Run()` calls `ProcessGyro/ProcessAccel` only when `ProcessTemperature()` succeeds; otherwise it returns without publishing the axis sample. | Temperature is a publication prerequisite for this driver. If a listener snapshot contains fresh axes but non-finite/missing temperature, the tester performs an independent reread; if reproduced, FAIL as inconsistent driver output. |
| ICM-42670-P accelerometer + gyroscope | Yes | `ICM42670P::UpdateTemperature()` reads TEMP_DATA and publishes to both accel and gyro; scheduled about once per second. | Separate auxiliary temperature evidence; not mixed into required axes. |
| BMM150 magnetometer / `sensor_mag` | No | PX4 BMM150 driver reads magnetic axes and trim compensation data; it does not read or publish a temperature measurement. Variables named `temp_msb` in the driver are temporary byte variables for trim coefficients, not a die-temperature channel. | Do not judge BMM150 from `temperature`; NaN is not a magnetometer failure. |
| BMP388 barometer / `sensor_baro` | Yes | PX4 BMP388 driver enables `BMP3_PRESS | BMP3_TEMP`; `get_sensor_data()` must succeed before it publishes pressure and temperature together. Temperature compensation is part of the pressure calculation. | Both pressure and temperature are required for a valid BMP388 pressure sample. A non-finite temperature makes the compensated pressure measurement INVALID/FAIL. |

### Audited source links

- [PX4 v1.17.0 BMI088 accelerometer driver](https://github.com/PX4/PX4-Autopilot/blob/v1.17.0/src/drivers/imu/bosch/bmi088/BMI088_Accelerometer.cpp)
- [PX4 v1.17.0 BMI088 gyroscope driver](https://github.com/PX4/PX4-Autopilot/blob/v1.17.0/src/drivers/imu/bosch/bmi088/BMI088_Gyroscope.cpp)
- [PX4 v1.17.0 ICM-42688-P driver](https://github.com/PX4/PX4-Autopilot/blob/v1.17.0/src/drivers/imu/invensense/icm42688p/ICM42688P.cpp)
- [PX4 v1.17.0 ICM-42670-P driver](https://github.com/PX4/PX4-Autopilot/blob/v1.17.0/src/drivers/imu/invensense/icm42670p/ICM42670P.cpp)
- [PX4 v1.17.0 BMM150 driver](https://github.com/PX4/PX4-Autopilot/blob/v1.17.0/src/drivers/magnetometer/bosch/bmm150/BMM150.cpp)
- [PX4 v1.17.0 BMP388 driver](https://github.com/PX4/PX4-Autopilot/blob/v1.17.0/src/drivers/barometer/bmp388/bmp388.cpp)

## Verdict semantics

- Required measurement fields remain sensor-specific: vector sensors require x/y/z; BMP388 pressure requires both pressure and its same-conversion temperature because temperature compensation is part of the BMP3 measurement path; battery checks voltage. Do not silently apply one generic field list to every sensor.
- `NOT_SUPPORTED`: the audited driver does not expose a temperature channel for that sensor. It is excluded from temperature judgement.
- `UNAVAILABLE`: the driver supports temperature but this snapshot did not provide a finite value. It is not automatically a device-temperature fault. Whether it invalidates the primary measurement depends on the driver: it does not invalidate BMI088 accel or ICM42670 axes by itself; for ICM42688 it contradicts the driver's publication gate and a repeated mismatch is FAIL; for BMP388 it invalidates compensated pressure because the driver requires the temperature conversion.
- `VALID`: finite temperature within the configured operating range.
- `OUT_OF_RANGE`: finite temperature outside the configured range. The tester requests an independent fresh sample; only a reproduced out-of-range result becomes FAIL. A one-off, unconfirmed sample is recorded as a note and does not become WARN.

Unknown sensor models are not assumed to have a temperature sensor. Their temperature field is not used until the exact driver is audited.

## ArduPilot path

ArduPilot temperature is currently evaluated by a separate MAVLink telemetry sub-check that separates `tempSrc=imu` and `tempSrc=baro`. That is not yet a per-chip driver capability map. It must not be treated as equivalent to the PX4 per-instance listener path; per-device attribution requires matching the telemetry source to an identified IMU/barometer instance.

## Related code

- `js-app/app/core/sensors.js`: PX4 capability map, per-topic required measurement fields, and separate temperature evidence.
- `js-app/app/core/data-quality.js`: data-quality evaluation over explicitly supplied required values.
- `js-app/tools/test-data-quality.mjs`: regression tests for BMI088 gyro, ICM-42688-P, BMM150, and BMP388 temperature behavior.
