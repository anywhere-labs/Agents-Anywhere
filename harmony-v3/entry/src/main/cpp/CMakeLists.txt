cmake_minimum_required(VERSION 3.5.0)
project(liquid_glass LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -O3 -ffast-math -fno-exceptions -fno-rtti")

add_library(liquid_glass SHARED
    liquid_glass_engine.cpp
    napi_init.cpp
)

target_include_directories(liquid_glass PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})

target_link_libraries(liquid_glass PUBLIC
    libace_napi.z.so
    libhilog_ndk.z.so
    libpixelmap.so
    libnative_window.so
    libEGL.so
    libGLESv3.so
    m
)
