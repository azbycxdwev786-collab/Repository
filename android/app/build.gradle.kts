plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.dubox.player"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.dubox.player"
        minSdk = 24
        targetSdk = 34
        versionCode = 2
        versionName = "1.1.0"

        buildConfigField(
            "String",
            "DUBOX_WEB_URL",
            "\"https://ais-pre-w6im5esxiszj32bbdubpnn-294954304397.asia-northeast1.run.app\""
        )
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
}
