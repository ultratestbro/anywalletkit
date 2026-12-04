cmake_minimum_required(VERSION 3.13)
project(anywalletkit_pq_hash C)

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)

# One C file for the scheme, shared with iOS, and the JNI layer over it.
add_library(anywalletkit_pq_hash SHARED
  ${CMAKE_CURRENT_SOURCE_DIR}/../cpp/lean_sphincs.c
  ${CMAKE_CURRENT_SOURCE_DIR}/src/main/cpp/lean_sphincs_jni.c)

target_include_directories(anywalletkit_pq_hash PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../cpp)

# -O2 in every build type: at -O0 a signature takes four times as long.
# Only the JNI entry points are exported.
target_compile_options(anywalletkit_pq_hash PRIVATE -O2 -Wall -Wextra -Werror -fvisibility=hidden)

# 16 KB pages (Android 15 and later); NDK r27 does not align for them unless asked.
target_link_options(anywalletkit_pq_hash PRIVATE -Wl,-z,max-page-size=16384)
