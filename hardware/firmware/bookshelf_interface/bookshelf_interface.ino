#include <Arduino.h>
#include <U8g2lib.h>
#include <Wire.h>

U8G2_SH1107_SEEED_128X128_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);

enum Action { NONE, UP, DOWN, LEFT, RIGHT, CLICK };
Action stableAction = Action::NONE;
Action lastReading;
Action currentAction;

unsigned long HOLD_TIME = 400;
unsigned long REPEAT_TIME = 150;
unsigned long DEBOUNCE_TIME = 30;

unsigned long holdTimer;
unsigned long repeatTimer;
unsigned long lastChange;

// Thresholds: measure your own joystick (Lab 4)
const int LOW_T = 400, HIGH_T = 600, CLICK_T = 900;

int currentIndex;
int maxIndex = 6;
int minIndex = 0;
int scrollbarHeight = 0;
int scrollbarYPosition;

String books[] =
{
  "Harry Potter",
  "Hunger Games",
  "The Stranger",
  "Source Code",
};

int currentMenuSize = sizeof(books) / sizeof(books[0]);

void setup() {
  Serial.begin(115200);
  u8g2.setBusClock(400000);
  u8g2.begin();
}

void loop() {
  currentAction = ReadJoystickAction();
  ControlInterfaceIndex(currentAction);
  showMenu(books, currentMenuSize, currentIndex, "Books");
  if(currentAction == Action::RIGHT || currentAction == Action::CLICK)
  {
    InteractCurrentButton();
  }
}


Action rawAction() {
  int a0 = analogRead(A0);
  int a1 = analogRead(A1);
  if (a0 > CLICK_T) return CLICK;
  if (a0 < LOW_T)   return UP;
  if (a0 > HIGH_T)  return DOWN;
  if (a1 < LOW_T)   return LEFT;
  if (a1 > HIGH_T)  return RIGHT;
  return NONE;
}

Action ReadJoystickAction()
{
  Action reading = rawAction();
  if(reading != lastReading)
  {
    lastReading = reading;
    lastChange = millis();
  }

  if(millis() - lastChange > DEBOUNCE_TIME && reading != stableAction)
  {
    stableAction = reading;
    holdTimer = millis();
    repeatTimer = millis();
    return stableAction;
  }

  if(stableAction != Action::NONE && stableAction != Action::CLICK 
    && millis() - holdTimer > HOLD_TIME && millis() - repeatTimer > REPEAT_TIME)
  {
      repeatTimer = millis();
      return stableAction;
  }

  return Action::NONE;
}

void ControlInterfaceIndex(Action action)
{
  switch(action)
  {
    case NONE:
      break;
    case UP:
      currentIndex--;
      break;
    case DOWN:
      currentIndex++;
      break;
  }
  if(currentIndex < 0)
    currentIndex = 0;
  if(currentIndex >= currentMenuSize)
    currentIndex = currentMenuSize - 1;
}

void InteractCurrentButton()
{
  Serial.println(books[currentIndex]);
}

void showMenu(String items[], int itemN, int selected, char* menuName) 
{
  if(selected == 0)
  {
    minIndex = 0;
    if(itemN > 6) maxIndex = 6;
    else maxIndex = itemN;
  }
  int itemY = 14;
  u8g2.clearBuffer();
  u8g2.setFont(u8g2_font_ncenB12_tr);

  u8g2.drawStr(0, itemY, menuName);
  itemY += 16;

  if(itemN > 6)
  {
    scrollbarHeight = (6/(float)itemN) * 128;
    scrollbarYPosition = (((float)minIndex/(float)itemN) * 128);
    u8g2.drawFrame(113, scrollbarYPosition, 15, scrollbarHeight);
  }
  else
  {
    scrollbarHeight = 0;
  }

  if(selected > maxIndex && itemN > maxIndex)
  {
    minIndex++;
    maxIndex++;
  }
  if(selected < minIndex)
  {
    minIndex--;
    maxIndex--;
  }

  // selected item: filled box, text drawn in the opposite colour
  u8g2.drawBox(0, itemY + 16*(selected-minIndex) - 15, 128, 15);
  u8g2.setFontMode(0);
  u8g2.setDrawColor(0);
  u8g2.drawStr(0, itemY + 16*(selected-minIndex), items[selected].c_str());
  
  u8g2.setDrawColor(1);
  for(int i = minIndex; i < itemN; i++)
  {
    if( i > maxIndex) break;
    if(i != selected)
    {
      u8g2.drawStr(0, itemY, items[i].c_str());
    }
    itemY += 16;
  }

  u8g2.sendBuffer();
}
