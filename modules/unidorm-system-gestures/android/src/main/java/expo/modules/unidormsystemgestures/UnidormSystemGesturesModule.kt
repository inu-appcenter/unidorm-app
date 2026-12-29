package expo.modules.unidormsystemgestures

import android.app.Activity
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.animation.PathInterpolator
import android.webkit.WebView
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.lang.ref.WeakReference
import java.lang.reflect.Field

class UnidormSystemGesturesModule : Module() {
  private var registeredActivityRef: WeakReference<ComponentActivity>? = null
  private var predictivePopCallback: OnBackPressedCallback? = null
  private var observedStackRef: WeakReference<ViewGroup>? = null

  private var activeTargetRef: WeakReference<View>? = null
  private var activePrevRef: WeakReference<View>? = null
  private var savedElevation: Float = 0f
  private var savedPrevVisibility: Int? = null
  private var isPopping: Boolean = false

  // One UI SineInOut90 curve for stack push/pop transitions
  private val oneUiSineInOut90 = PathInterpolator(0.33f, 0f, 0.10f, 1f)

  companion object {
    private const val MAX_DRAG_SHIFT_RATIO = 0.32f
    private const val PREV_PARALLAX_RATIO = 0.22f
    private const val MAX_DIM_ALPHA = 0.30f
    private const val PUSH_DURATION_MS = 320L
    private const val POP_DURATION_MS = 280L
    private const val CANCEL_DURATION_MS = 240L
    private const val COMMIT_DURATION_MS = 250L
    private const val DIM_VIEW_TAG = "unidorm_stack_dim_scrim"
  }

  override fun definition() = ModuleDefinition {
    Name("UnidormSystemGestures")

    Events("onPredictiveBackPop")

    Function("getGestureInsets") {
      val activity = appContext.currentActivity ?: return@Function null
      val decorView = activity.window?.decorView ?: return@Function null
      val insets = ViewCompat.getRootWindowInsets(decorView)
        ?.getInsets(WindowInsetsCompat.Type.systemGestures())
        ?: return@Function null
      val density = activity.resources.displayMetrics.density
      if (density <= 0f) return@Function null

      mapOf(
        "left" to insets.left / density,
        "right" to insets.right / density,
        "top" to insets.top / density,
        "bottom" to insets.bottom / density
      )
    }

    AsyncFunction("setWebViewHapticsEnabled") { enabled: Boolean ->
      val activity = appContext.currentActivity ?: return@AsyncFunction
      activity.runOnUiThread {
        val decorView = activity.window?.decorView ?: return@runOnUiThread
        applyWebViewHaptics(decorView, enabled)
      }
    }

    AsyncFunction("setBackMode") { mode: String ->
      applyBackMode(mode)
    }

    AsyncFunction("animatePop") { promise: Promise ->
      val activity = appContext.currentActivity ?: run {
        promise.resolve(false)
        return@AsyncFunction
      }
      activity.runOnUiThread {
        if (isPopping) {
          promise.resolve(false)
          return@runOnUiThread
        }
        val decorView = activity.window?.decorView ?: run {
          promise.resolve(false)
          return@runOnUiThread
        }
        val screenStack = findScreenStack(decorView)
        val (target, prev) = resolveTargetAndPrevViews(activity, screenStack) ?: run {
          promise.resolve(false)
          return@runOnUiThread
        }
        if (prev == null || target.width <= 0) {
          promise.resolve(false)
          return@runOnUiThread
        }

        isPopping = true
        animateScreenOut(target, prev, POP_DURATION_MS) {
          isPopping = false
          promise.resolve(true)
        }
      }
    }

    OnDestroy {
      val activity = registeredActivityRef?.get()
      if (activity != null) {
        activity.runOnUiThread {
          restoreTargetState()
          observedStackRef?.get()?.setOnHierarchyChangeListener(null)
          observedStackRef = null
          predictivePopCallback?.remove()
          predictivePopCallback = null
          registeredActivityRef = null
          isPopping = false
        }
      } else {
        observedStackRef?.get()?.setOnHierarchyChangeListener(null)
        observedStackRef = null
        predictivePopCallback?.remove()
        predictivePopCallback = null
        registeredActivityRef = null
        isPopping = false
      }
    }
  }

  private fun applyBackMode(mode: String) {
    val activity = appContext.currentActivity as? ComponentActivity ?: return
    activity.runOnUiThread {
      ensureStackTransitionListener(activity)
      val reactCallback = findReactBackPressedCallback(activity)
      val popCallback = ensurePredictivePopCallback(activity)

      when (mode) {
        "system" -> {
          popCallback.isEnabled = false
          reactCallback?.isEnabled = false
        }
        "predictivePop" -> {
          reactCallback?.isEnabled = false
          popCallback.isEnabled = true
        }
        else -> {
          popCallback.isEnabled = false
          reactCallback?.isEnabled = true
        }
      }
    }
  }

  private fun ensureStackTransitionListener(activity: Activity) {
    val decorView = activity.window?.decorView ?: return
    val stack = findScreenStack(decorView) ?: return
    if (observedStackRef?.get() === stack) return

    observedStackRef?.get()?.setOnHierarchyChangeListener(null)
    observedStackRef = WeakReference(stack)

    stack.setOnHierarchyChangeListener(object : ViewGroup.OnHierarchyChangeListener {
      override fun onChildViewAdded(parent: View?, child: View?) {
        val group = parent as? ViewGroup ?: return
        val newScreen = child ?: return
        if (group.childCount < 2) return
        val prevScreen = group.getChildAt(group.childCount - 2) ?: return
        if (prevScreen === newScreen) return

        // Close the gap before JS useFocusEffect calls setBackMode("predictivePop"):
        // while a sub-screen exists on the stack, never leave both callbacks disabled.
        val componentActivity = activity as? ComponentActivity
        if (componentActivity != null) {
          val reactCallback = findReactBackPressedCallback(componentActivity)
          if (reactCallback?.isEnabled != true) {
            ensurePredictivePopCallback(componentActivity).isEnabled = true
          }
        }

        val runPushAnimation = {
          val w = (group.width.takeIf { it > 0 } ?: newScreen.width).toFloat()
          if (w > 0f) {
            val density = newScreen.resources.displayMetrics.density
            newScreen.animate().cancel()
            newScreen.translationX = w
            newScreen.elevation = 12f * density
            newScreen.visibility = View.VISIBLE
            newScreen.setLayerType(View.LAYER_TYPE_HARDWARE, null)

            val prevGroup = prevScreen as? ViewGroup
            val dim = prevGroup?.let { ensureDimView(it) }
            prevScreen.animate().cancel()
            prevScreen.translationX = 0f
            prevScreen.setLayerType(View.LAYER_TYPE_HARDWARE, null)
            dim?.animate()?.cancel()
            dim?.alpha = 0f

            newScreen.animate()
              .translationX(0f)
              .setDuration(PUSH_DURATION_MS)
              .setInterpolator(oneUiSineInOut90)
              .withEndAction {
                newScreen.setLayerType(View.LAYER_TYPE_NONE, null)
              }
              .start()

            prevScreen.animate()
              .translationX(-w * PREV_PARALLAX_RATIO)
              .setDuration(PUSH_DURATION_MS)
              .setInterpolator(oneUiSineInOut90)
              .withEndAction {
                prevScreen.setLayerType(View.LAYER_TYPE_NONE, null)
              }
              .start()

            dim?.animate()
              ?.alpha(MAX_DIM_ALPHA)
              ?.setDuration(PUSH_DURATION_MS)
              ?.setInterpolator(oneUiSineInOut90)
              ?.start()
          }
        }

        if (newScreen.width > 0 && group.width > 0) {
          runPushAnimation()
        } else {
          newScreen.visibility = View.INVISIBLE
          newScreen.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
              if (newScreen.viewTreeObserver.isAlive) {
                newScreen.viewTreeObserver.removeOnPreDrawListener(this)
              }
              runPushAnimation()
              return false
            }
          })
        }
      }

      override fun onChildViewRemoved(parent: View?, child: View?) {
        val group = parent as? ViewGroup ?: return
        isPopping = false
        if (group.childCount > 0) {
          val newTop = group.getChildAt(group.childCount - 1)
          newTop.animate().cancel()
          newTop.translationX = 0f
          newTop.visibility = View.VISIBLE
          newTop.setLayerType(View.LAYER_TYPE_NONE, null)
          (newTop as? ViewGroup)?.let { removeDimView(it) }
        }
      }
    })
  }

  private fun ensureDimView(prev: ViewGroup): View {
    val existing = prev.findViewWithTag<View>(DIM_VIEW_TAG)
    if (existing != null) {
      existing.bringToFront()
      return existing
    }
    val dim = View(prev.context).apply {
      tag = DIM_VIEW_TAG
      setBackgroundColor(Color.BLACK)
      alpha = 0f
      isClickable = false
      isFocusable = false
      elevation = 64f
    }
    prev.addView(
      dim,
      ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )
    return dim
  }

  private fun removeDimView(prev: ViewGroup) {
    val existing = prev.findViewWithTag<View>(DIM_VIEW_TAG) ?: return
    existing.animate().cancel()
    prev.removeView(existing)
  }

  private fun ensurePredictivePopCallback(activity: ComponentActivity): OnBackPressedCallback {
    val existingActivity = registeredActivityRef?.get()
    val existingCallback = predictivePopCallback
    if (existingActivity === activity && existingCallback != null) {
      return existingCallback
    }

    existingCallback?.remove()
    val callback = object : OnBackPressedCallback(false) {
      override fun handleOnBackStarted(backEvent: BackEventCompat) {
        if (isPopping) return
        restoreTargetState()
        val decorView = activity.window?.decorView ?: return
        val screenStack = findScreenStack(decorView)
        val (target, prev) = resolveTargetAndPrevViews(activity, screenStack) ?: return
        val density = target.resources.displayMetrics.density

        activeTargetRef = WeakReference(target)
        target.animate().cancel()
        savedElevation = target.elevation
        target.elevation = 12f * density
        target.setLayerType(View.LAYER_TYPE_HARDWARE, null)

        if (prev != null) {
          prev.animate().cancel()
          activePrevRef = WeakReference(prev)
          if (prev.visibility == View.INVISIBLE) {
            savedPrevVisibility = prev.visibility
            prev.visibility = View.VISIBLE
          }
          prev.setLayerType(View.LAYER_TYPE_HARDWARE, null)
          val prevGroup = prev as? ViewGroup
          val dim = prevGroup?.let { ensureDimView(it) }
          dim?.animate()?.cancel()
          dim?.alpha = MAX_DIM_ALPHA
          prev.translationX = -prev.width * PREV_PARALLAX_RATIO
        }
      }

      override fun handleOnBackProgressed(backEvent: BackEventCompat) {
        if (isPopping) return
        val target = activeTargetRef?.get() ?: return
        val p = backEvent.progress.coerceIn(0f, 1f)

        // Stack-style swipe: keep 1:1 scale/corners, slide top screen right
        target.translationX = target.width * MAX_DRAG_SHIFT_RATIO * p

        activePrevRef?.get()?.let { prev ->
          prev.translationX = -prev.width * PREV_PARALLAX_RATIO * (1f - p)
          val dim = (prev as? ViewGroup)?.findViewWithTag<View>(DIM_VIEW_TAG)
          dim?.alpha = MAX_DIM_ALPHA * (1f - p)
        }
      }

      override fun handleOnBackCancelled() {
        if (isPopping) return
        val target = activeTargetRef?.get()
        val prev = activePrevRef?.get()

        if (prev != null) {
          val dim = (prev as? ViewGroup)?.findViewWithTag<View>(DIM_VIEW_TAG)
          prev.animate()
            .translationX(-prev.width * PREV_PARALLAX_RATIO)
            .setDuration(CANCEL_DURATION_MS)
            .setInterpolator(oneUiSineInOut90)
            .withEndAction {
              prev.setLayerType(View.LAYER_TYPE_NONE, null)
            }
            .start()
          dim?.animate()
            ?.alpha(MAX_DIM_ALPHA)
            ?.setDuration(CANCEL_DURATION_MS)
            ?.setInterpolator(oneUiSineInOut90)
            ?.start()
        }

        if (target == null) {
          restoreTargetState()
          return
        }

        target.animate()
          .translationX(0f)
          .setDuration(CANCEL_DURATION_MS)
          .setInterpolator(oneUiSineInOut90)
          .withEndAction {
            target.setLayerType(View.LAYER_TYPE_NONE, null)
            target.elevation = savedElevation
            activeTargetRef = null
            activePrevRef = null
            savedElevation = 0f
            savedPrevVisibility = null
          }
          .start()
      }

      override fun handleOnBackPressed() {
        // Keep the callback enabled while popping so rapid repeated back presses
        // are absorbed here instead of falling through to OS exit (back-to-home).
        if (isPopping) return

        var target = activeTargetRef?.get()
        var prev = activePrevRef?.get()

        if (target == null) {
          val decorView = activity.window?.decorView
          val screenStack = decorView?.let { findScreenStack(it) }
          val resolved = screenStack?.let { resolveTargetAndPrevViews(activity, it) }
          target = resolved?.first
          prev = resolved?.second
        }

        isPopping = true

        if (target == null) {
          sendEvent("onPredictiveBackPop", emptyMap<String, Any>())
          restoreTargetState()
          isPopping = false
          return
        }

        val capturedTarget = target
        animateScreenOut(capturedTarget, prev, COMMIT_DURATION_MS) {
          sendEvent("onPredictiveBackPop", emptyMap<String, Any>())
          activeTargetRef = null
          activePrevRef = null
          savedElevation = 0f
          savedPrevVisibility = null
          capturedTarget.postDelayed({
            if (isPopping) isPopping = false
          }, 450L)
        }
      }
    }

    activity.onBackPressedDispatcher.addCallback(activity, callback)
    registeredActivityRef = WeakReference(activity)
    predictivePopCallback = callback
    return callback
  }

  private fun animateScreenOut(
    target: View,
    prev: View?,
    durationMs: Long,
    onComplete: () -> Unit,
  ) {
    val density = target.resources.displayMetrics.density
    target.animate().cancel()
    target.elevation = 12f * density
    target.setLayerType(View.LAYER_TYPE_HARDWARE, null)

    val prevGroup = prev as? ViewGroup
    val dim = prevGroup?.findViewWithTag<View>(DIM_VIEW_TAG)
    if (prev != null) {
      prev.animate().cancel()
      if (prev.visibility == View.INVISIBLE) {
        prev.visibility = View.VISIBLE
      }
      prev.setLayerType(View.LAYER_TYPE_HARDWARE, null)
      prev.animate()
        .translationX(0f)
        .setDuration(durationMs)
        .setInterpolator(oneUiSineInOut90)
        .withEndAction {
          prev.setLayerType(View.LAYER_TYPE_NONE, null)
        }
        .start()
    }
    dim?.animate()?.cancel()
    dim?.animate()
      ?.alpha(0f)
      ?.setDuration(durationMs)
      ?.setInterpolator(oneUiSineInOut90)
      ?.start()

    target.animate()
      .translationX(target.width.toFloat())
      .setDuration(durationMs)
      .setInterpolator(oneUiSineInOut90)
      .withEndAction {
        target.visibility = View.INVISIBLE
        target.setLayerType(View.LAYER_TYPE_NONE, null)
        prevGroup?.let { removeDimView(it) }
        onComplete()
      }
      .start()
  }

  private fun restoreTargetState() {
    activeTargetRef?.get()?.let { target ->
      target.animate().cancel()
      target.translationX = 0f
      target.visibility = View.VISIBLE
      target.elevation = savedElevation
      target.setLayerType(View.LAYER_TYPE_NONE, null)
    }
    activePrevRef?.get()?.let { prev ->
      prev.animate().cancel()
      prev.setLayerType(View.LAYER_TYPE_NONE, null)
      val vis = savedPrevVisibility
      if (vis != null) prev.visibility = vis
    }
    activeTargetRef = null
    activePrevRef = null
    savedElevation = 0f
    savedPrevVisibility = null
  }

  private fun resolveTargetAndPrevViews(
    activity: Activity,
    screenStack: ViewGroup?,
  ): Pair<View, View?>? {
    if (screenStack != null && screenStack.childCount > 0) {
      val visibleChildren = mutableListOf<View>()
      for (i in 0 until screenStack.childCount) {
        val child = screenStack.getChildAt(i)
        if (child.visibility != View.GONE && child.width > 0 && child.height > 0) {
          visibleChildren.add(child)
        }
      }
      if (visibleChildren.isNotEmpty()) {
        val target = visibleChildren.last()
        val prev = if (visibleChildren.size >= 2) visibleChildren[visibleChildren.size - 2] else null
        return Pair(target, prev)
      }
    }
    val content = activity.findViewById<ViewGroup>(android.R.id.content) ?: return null
    val fallback = if (content.childCount > 0) content.getChildAt(0) else null
    return fallback?.let { Pair(it, null) }
  }

  private fun findScreenStack(view: View): ViewGroup? {
    if (view is ViewGroup && view.javaClass.name == "com.swmansion.rnscreens.ScreenStack") {
      return view
    }
    if (view is ViewGroup) {
      for (i in view.childCount - 1 downTo 0) {
        val found = findScreenStack(view.getChildAt(i))
        if (found != null) return found
      }
    }
    return null
  }

  private fun applyWebViewHaptics(view: View, enabled: Boolean) {
    if (view is WebView) {
      view.isHapticFeedbackEnabled = enabled
    }
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        applyWebViewHaptics(view.getChildAt(i), enabled)
      }
    }
  }

  private fun findReactBackPressedCallback(activity: Activity): OnBackPressedCallback? {
    var current: Class<*>? = activity.javaClass
    while (current != null) {
      try {
        val field: Field = current.getDeclaredField("mBackPressedCallback")
        field.isAccessible = true
        val value = field.get(activity)
        if (value is OnBackPressedCallback) {
          return value
        }
      } catch (_: NoSuchFieldException) {
        // Walk up the superclass hierarchy (MainActivity -> ReactActivity)
      } catch (_: Throwable) {
        return null
      }
      current = current.superclass
    }
    return null
  }
}
