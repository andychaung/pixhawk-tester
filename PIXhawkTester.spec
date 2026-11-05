# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['pixhawk_tester_gui.py'],
    pathex=[],
    binaries=[],
    datas=[('connection.py', '.'), ('test_framework.py', '.'), ('sensor_tests.py', '.'), ('pixhawk_v6x_tests.py', '.'), ('memory_tests.py', '.'), ('hardware_tests.py', '.'), ('can_tests.py', '.'), ('factory_reset.py', '.')],
    hiddenimports=['pymavlink.dialects.v10.all', 'pymavlink.dialects.v20.all', 'pymavlink.generator.mavcrc', 'pymavlink.generator.mavparse'],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='PIXhawkTester',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
